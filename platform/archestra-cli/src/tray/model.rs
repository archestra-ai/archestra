//! What the menu of the tray icon shows, built from plain data ([`State`])
//! with no OS types, so that every system tests it. The drawing of each OS
//! turns the [`Entry`]s into its own menu, and a click gives back the
//! [`Action`] of the entry.

/// The product name when a context does not name its own.
pub const PRODUCT: &str = "Archestra";

/// A text that a command printed, as the tray icon of `product` shows it.
/// The commands call the product by the name of [`PRODUCT`]; a deployment
/// with a name of its own reads that name in every line of a run, in its
/// menu, its dialogs and its notifications. Only the word itself
/// changes: `ArchestraTray`, a path or the command `archestra` stay.
pub fn branded(text: &str, product: &str) -> String {
    if product == PRODUCT || !text.contains(PRODUCT) {
        return text.to_owned();
    }
    let word = |character: Option<char>| character.is_some_and(|c| c.is_alphanumeric() || c == '_');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(PRODUCT) {
        let (before, from) = rest.split_at(at);
        let after = &from[PRODUCT.len()..];
        out.push_str(before);
        let inside = word(before.chars().next_back()) || word(after.chars().next());
        out.push_str(if inside { PRODUCT } else { product });
        rest = after;
    }
    out.push_str(rest);
    out
}

/// What the menu is built from. [`super::snapshot`] reads it again each
/// time the menu opens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    /// The product name: the `appName` of the current context.
    pub product: String,
    pub contexts: Contexts,
    /// Whether the current context's Archestra answered the last check.
    pub reach: Reach,
    /// Every app that the program connects, in the order of the built-in
    /// list.
    pub apps: Vec<AppLine>,
    pub bridge: Bridge,
    /// The current context's Archestra serves another program: its version,
    /// when it names one.
    pub update: Option<Option<String>>,
    /// A run of `archestra update` is in work.
    pub updating: bool,
    /// "Check for updates" is in work: it asks, and installs nothing yet.
    pub checking: bool,
    /// A switch of the context is in work.
    pub switching: bool,
    /// A run is in work (a connect, a sign-in, a disconnect, the MCP
    /// bridge, an update, a change of the contexts): the contexts are not
    /// renamed or removed meanwhile.
    pub busy: bool,
    /// The tray icon starts at login.
    pub at_login: bool,
    /// The current deployment keeps the setup of a client that is
    /// disconnected, and connects it again with no approval.
    pub keeps_setups: bool,
    /// This desktop has the window of the upload of the Claude Code
    /// sessions: the menu has the line that opens it.
    pub upload: bool,
    /// The menu of this desktop draws a picture before a line: a line says
    /// its state with its [`Sign`], and not with words. The renderer sets
    /// it; the words are for a menu that draws no picture.
    pub signs: bool,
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
    /// In work: a blue dot.
    Working,
    /// It needs the person: an amber dot with an exclamation mark.
    Needs,
    /// It failed, or does not answer: a red dot with an exclamation mark.
    Failed,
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
    /// The setup of an app that is connected, as `connect::status` says it.
    /// `None`: none, or its receipt cannot be read.
    pub setup: Option<Setup>,
    /// The last run of the app failed: "Reconnect all" offers to set it up
    /// again.
    pub failed_run: bool,
    /// The steps of the run of the app that is in work, as its status has
    /// them: the app's menu lists them while the run goes on. Empty: no run.
    pub run: Vec<Step>,
    /// A run turns one part of the app's setup on or off. The app keeps its
    /// status and its other parts meanwhile.
    pub part_run: Option<PartRun>,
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
    /// Under the step: the code to compare with the browser, what to do,
    /// or why it failed.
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
    /// A step needs the person, or failed: "Reconnect all" repairs it.
    pub needs_person: bool,
}

/// The item that signs an app in to the MCP gateway: the line of the
/// sign-in step while it is needed. The notifications send the person to
/// it.
pub const SIGN_IN_ITEM: &str = "Sign in to the MCP gateway";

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
        /// One line for each MCP server: its name and its state. `None`:
        /// the MCP bridge did not write them yet.
        servers: Option<Vec<(String, String)>>,
    },
    /// A start or a stop from the tray is in work.
    Busy,
}

/// What a click does. [`super::actions`] carries it out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Connect {
        app: &'static str,
    },
    /// Stops the connect of the app that runs.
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
    /// "Reconnect" of the connected deployment: every client that is
    /// connected gets its setup anew, and every client that the
    /// deployment remembers is connected again.
    ReconnectAll,
    /// "Add from profile…" of the hosts window: the dialog that opens the
    /// profile of a deployment, which the Connect page downloads.
    AddContext,
    /// "Manage hosts…": the window that adds, renames and removes the
    /// hosts.
    ManageHosts,
    /// The window that asks for the new name of the context.
    RenameContext {
        name: String,
    },
    /// Removes the context from this computer, after a yes.
    RemoveContext {
        name: String,
    },
    StartBridge,
    StopBridge,
    /// The page of the app's maker that installs it.
    Install {
        app: &'static str,
    },
    /// The Connect page of the current context.
    OpenConnectPage,
    Update,
    /// "Check for updates": asks the Archestra of the current context for
    /// its program now, and offers the update when it serves another one.
    CheckForUpdates,
    AtLogin {
        on: bool,
    },
    /// "Dreamer upload": the window of the Claude Code sessions, which
    /// chooses them, uploads them and shows how the upload goes.
    UploadSessions,
    Quit,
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
    Separator,
    Item {
        label: String,
        /// `None`: the click does nothing (a host while a run is in work).
        action: Option<Action>,
        mark: Mark,
        /// The picture before the label: the sign of a host.
        icon: Option<Icon>,
    },
    /// A line that opens more lines. `detail` shows at its right edge;
    /// `icon` is the picture before the label.
    Submenu {
        label: String,
        detail: Option<String>,
        icon: Option<Icon>,
        entries: Vec<Entry>,
    },
    /// A line that only says the state of something, with a picture: its
    /// sign before its label. Greyed, as a note is.
    Stated {
        label: String,
        sign: Sign,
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
}

impl Icon {
    pub fn app(app: &'static str) -> Self {
        Self {
            app: Some(app),
            sign: None,
        }
    }

    pub fn sign(sign: Sign) -> Self {
        Self {
            app: None,
            sign: Some(sign),
        }
    }
}

/// The first word of the line that opens the clients.
pub const CLIENTS: &str = "Clients";

/// The menu, built again each time it opens.
pub fn menu(state: &State) -> Vec<Entry> {
    let contexts = match &state.contexts {
        Contexts::Ready(contexts) if !contexts.is_empty() => contexts,
        Contexts::Ready(_) => return not_set_up(state),
        Contexts::Unreadable(reason) => {
            return vec![
                Entry::Note(reason.clone()),
                Entry::Separator,
                at_login(state),
                quit(),
            ];
        }
    };
    let current = contexts.iter().find(|context| context.current);
    // The hosts first, each with its state: a click connects or
    // disconnects it. Then the line of the window that manages them.
    let mut entries: Vec<Entry> = contexts
        .iter()
        .map(|context| host_entry(context, state))
        .collect();
    entries.push(item(
        MANAGE_HOSTS.to_owned(),
        Action::ManageHosts,
        Mark::None,
    ));
    entries.push(Entry::Separator);
    if let Some(current) = current {
        // "Connect all" stands at the top, beside the line of the clients
        // and not behind it: it is there so that nobody opens the clients
        // one by one.
        entries.push(connect_all(state));
        entries.push(Entry::Separator);
        // Every app, behind one line: the list is long. What the line says
        // of them all is in its label, not at the right edge: a menu is as
        // wide as its widest label plus its widest detail, and the widest
        // label here (the connection) has none.
        let (clients_sign, clients_words) = clients_state(&state.apps);
        entries.push(Entry::Submenu {
            label: if state.signs {
                CLIENTS.to_owned()
            } else {
                format!("{CLIENTS} · {clients_words}")
            },
            detail: None,
            icon: state.signs.then_some(Icon::sign(clients_sign)),
            entries: clients_entries(state),
        });
        entries.push(Entry::Submenu {
            label: "Local MCP bridge".to_owned(),
            detail: None,
            icon: state
                .signs
                .then_some(Icon::sign(bridge_sign(&state.bridge, current))),
            entries: bridge_entries(&state.bridge, current, state.signs),
        });
        // One line for the upload: its window does the rest.
        if state.upload && current.connected {
            entries.push(item(
                DREAMER_UPLOAD.to_owned(),
                Action::UploadSessions,
                Mark::None,
            ));
        }
        entries.push(Entry::Separator);
    }
    // One line for the update: the update that the check of every minute
    // found, else the check that the person asks for.
    if state.updating {
        entries.push(Entry::Note("Updating…".to_owned()));
    } else if state.checking {
        entries.push(Entry::Note("Checking for updates…".to_owned()));
    } else if let Some(version) = &state.update {
        entries.push(item(
            update_label(version.as_deref()),
            Action::Update,
            Mark::None,
        ));
    } else if current.is_some() {
        entries.push(item(
            "Check for updates".to_owned(),
            Action::CheckForUpdates,
            Mark::None,
        ));
    }
    entries.push(at_login(state));
    entries.push(quit());
    entries
}

/// What the menu shows, as a tree with no actions: `archestra status`
/// prints it. Each line has the sign and the words of its line in the menu.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Overview {
    pub product: String,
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
        product: state.product.clone(),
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
    let (sign, words) = match health(state) {
        Health::Connected => (Sign::On, "Connected"),
        Health::Connecting => (Sign::Working, "Connecting…"),
        Health::NotConnected => (Sign::Off, "Disconnected"),
        Health::Failed => (Sign::Failed, "Can't reach"),
    };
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
            let state = match &app.status {
                AppStatus::ConnectedElsewhere(context) => format!("Connected to {context}"),
                _ => words.to_owned(),
            };
            Some(Line {
                id: Some(app.id),
                lines: steps
                    .iter()
                    .map(|step| Line {
                        part: step.part.clone(),
                        ..Line::of(&step.label, &step.state, step.sign)
                    })
                    .collect(),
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
        Bridge::Busy => "Working…".to_owned(),
        _ if !current.connected => BRIDGE_WAITS.to_owned(),
        Bridge::Stopped => "Stopped".to_owned(),
        Bridge::Running { servers } => running_line(servers.as_deref()),
    };
    let servers = match bridge {
        Bridge::Running { servers } if current.connected => servers
            .iter()
            .flatten()
            .map(|(name, state)| Line::of(name, server_words(state), server_sign(state)))
            .collect(),
        _ => Vec::new(),
    };
    Line {
        lines: servers,
        ..Line::of("Local MCP bridge", words, sign)
    }
}

/// The tooltip of the icon: the product, and what the first line of the
/// menu says.
pub fn tooltip(state: &State) -> String {
    let product = &state.product;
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
        (Some(current), Reach::Unknown) => format!("Connecting to {}…", current.shown()),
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
    vec![
        item(MANAGE_HOSTS.to_owned(), Action::ManageHosts, Mark::None),
        Entry::Separator,
        at_login(state),
        quit(),
    ]
}

/// The line that opens the window of the hosts.
pub const MANAGE_HOSTS: &str = "Manage hosts…";

/// The line of a host. A click connects the host, or disconnects the
/// connected one; both ask first. Its sign says its state: the connected
/// host has the sign of the connection, as the badge does, and an
/// Archestra that does not answer is said in words too, because the red
/// sign alone does not say why. While a run is in work, the line does
/// nothing.
fn host_entry(context: &ContextLine, state: &State) -> Entry {
    let name = context.name.clone();
    let action = if context.connected {
        Action::DisconnectContext { name }
    } else if context.current {
        Action::ConnectContext { name }
    } else {
        Action::UseContext { name }
    };
    let (sign, words) = host_state(context, state);
    let label = match (state.signs, sign) {
        (true, Sign::Failed) => format!("Can't reach {}", context.shown()),
        (true, _) => context.shown(),
        (false, _) => format!("{} · {words}", context.shown()),
    };
    Entry::Item {
        label,
        action: (!in_work(state)).then_some(action),
        mark: Mark::None,
        icon: state.signs.then_some(Icon::sign(sign)),
    }
}

/// The state of a host: its sign, and the same in words. The connected
/// host says what the badge says: whether its Archestra answers, and not
/// only that it is connected.
pub fn host_state(context: &ContextLine, state: &State) -> (Sign, &'static str) {
    match (context.connected, context.current) {
        (false, _) => (Sign::Off, "Disconnected"),
        (true, false) => (Sign::On, "Connected"),
        (true, true) => match health(state) {
            Health::Connected => (Sign::On, "Connected"),
            Health::Connecting => (Sign::Working, "Connecting…"),
            Health::Failed => (Sign::Failed, "Can't reach"),
            Health::NotConnected => (Sign::Off, "Disconnected"),
        },
    }
}

/// What the line of the clients says of them all: a run in work, a
/// sign-in that is needed, else how many are connected. The menu is the
/// current context's: a client that is connected to another context is not
/// connected here, in this line and in its own.
fn clients_state(apps: &[AppLine]) -> (Sign, String) {
    let busy = any_in_work(apps);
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
        _ if busy => "Working…".to_owned(),
        _ if sign_in_needed => "Sign-in needed".to_owned(),
        0 => "None connected".to_owned(),
        count => format!("{count} connected"),
    };
    (sign, words)
}

/// The sign of a connected client, from its setup: red when a step
/// failed, amber when a step or the sign-in needs the person, else green.
/// It is never greener than the steps behind it.
fn connected_sign(app: &AppLine) -> Sign {
    let Some(setup) = &app.setup else {
        return Sign::On;
    };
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

/// "Reconnect all", at the top of the clients: only while the connected
/// host has something to repair or to bring back ([`reconnects`]), since a
/// line that repairs has no place where nothing is broken. It sets up
/// again each connected client whose setup is not whole, and brings back
/// the ones that the host remembers. Greyed while a run is in work.
fn reconnect_all(state: &State) -> Option<Entry> {
    let connected = current(state).is_some_and(|current| current.connected);
    if !connected || !reconnects(state) {
        return None;
    }
    Some(if in_work(state) {
        Entry::Note("Reconnect all".to_owned())
    } else {
        item("Reconnect all".to_owned(), Action::ReconnectAll, Mark::None)
    })
}

/// A client is there to connect. Only once a check of the deployment got an
/// answer: until then the menu does not know which clients it sets up on
/// its Connect page only, and "Connect all" would find nothing to do.
fn connects(state: &State) -> bool {
    state.reach == Reach::Reachable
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

/// The connected deployment has a client with a reason to connect again,
/// which needs no approval: one whose setup is not whole, and one that the
/// deployment remembers. With every client connected and whole there is
/// nothing to reconnect.
fn reconnects(state: &State) -> bool {
    state.keeps_setups
        && state
            .apps
            .iter()
            .any(|app| app.status == AppStatus::Remembered || repairs(app))
}

/// A connected client has a reason to be set up again: a step of its setup
/// needs the person or failed, or its last run failed.
fn repairs(app: &AppLine) -> bool {
    app.status == AppStatus::Connected
        && (app.setup.as_ref().is_some_and(|setup| setup.needs_person) || app.failed_run)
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
/// connects here, then the line that opens the Connect page, where the
/// other clients are set up. A client that the program cannot connect to
/// the current deployment has no line: one that the deployment does not
/// offer, and one that it sets up on its Connect page only.
fn clients_entries(state: &State) -> Vec<Entry> {
    let mut entries: Vec<Entry> = Vec::new();
    if let Some(reconnect) = reconnect_all(state) {
        entries.push(reconnect);
        entries.push(Entry::Separator);
    }
    entries.extend(
        state
            .apps
            .iter()
            .filter_map(|app| app_entry(app, state.signs)),
    );
    if !entries.is_empty() {
        entries.push(Entry::Separator);
    }
    entries.push(item(
        MORE_CLIENTS.to_owned(),
        Action::OpenConnectPage,
        Mark::None,
    ));
    entries
}

/// The last line of the clients: it opens the Connect page of the current
/// context.
pub const MORE_CLIENTS: &str = "More clients…";

/// The line of a client. `None`: the program cannot connect it to the
/// current deployment, so the menu does not list it. With `signs`, the
/// state is the badge on the logo, and the line has no words for it.
fn app_entry(app: &AppLine, signs: bool) -> Option<Entry> {
    let action = |label: &str, action: Action| item(label.to_owned(), action, Mark::None);
    let connect = |label: &str| action(label, Action::Connect { app: app.id });
    let disconnect = || action("Disconnect", Action::Disconnect { app: app.id });
    let cancel = || action("Cancel", Action::Cancel { app: app.id });
    let mut entries = Vec::new();
    let (sign, detail) = app_face(app)?;
    if let Some(part_run) = &app.part_run {
        // A run turns one part on or off: the other parts stay as they
        // are, and Cancel stops the run. The last part that turns off
        // takes the app off before the run ends: its receipt is gone, and
        // the line still shows the run and its Cancel until it ends.
        let setup = app.setup.as_ref();
        let steps = setup
            .map(|setup| setup.steps.as_slice())
            .unwrap_or_default();
        let sign_in_needed = setup.is_some_and(|setup| setup.sign_in_needed);
        entries.extend(part_run_entries(
            app,
            steps,
            sign_in_needed,
            part_run,
            signs,
        ));
        if !part_run.cancelling {
            if !entries.is_empty() {
                entries.push(Entry::Separator);
            }
            entries.push(cancel());
        }
        let (sign, detail) = if app.status == AppStatus::Connected {
            (sign, detail)
        } else {
            (Sign::Working, "Disconnecting…")
        };
        return Some(client_submenu(app, signs, sign, detail, entries));
    }
    match &app.status {
        // A deployment that keeps the setup (Disconnected) connects it
        // again with no approval.
        AppStatus::NotConnected | AppStatus::Remembered => {
            entries.push(connect("Connect"));
        }
        AppStatus::NotInstalled => {
            entries.push(action("Install", Action::Install { app: app.id }));
        }
        AppStatus::Disabled | AppStatus::PageOnly => return None,
        AppStatus::ConnectedElsewhere(context) => {
            // Not connected to the current context. Its lines say where
            // it is connected: Connect replaces that setup, Disconnect
            // removes it. The steps of that setup show under its context.
            entries.push(Entry::Note(format!("Connected to {context}")));
            entries.push(Entry::Separator);
            entries.push(connect("Connect"));
            entries.push(disconnect());
        }
        AppStatus::Connected => {
            // The steps of the setup and their states, then what to do.
            let setup = app.setup.as_ref();
            let steps = setup
                .map(|setup| setup.steps.as_slice())
                .unwrap_or_default();
            let sign_in_needed = setup.is_some_and(|setup| setup.sign_in_needed);
            entries.extend(
                steps
                    .iter()
                    .map(|step| switch_entry(app.id, step, signs, sign_in_needed)),
            );
            if !steps.is_empty() {
                entries.push(Entry::Separator);
            } else if sign_in_needed {
                // A setup of before keeps no steps: the sign-in has its own
                // line.
                entries.push(action(SIGN_IN_ITEM, Action::SignIn { app: app.id }));
            }
            entries.push(disconnect());
        }
        AppStatus::EarlierVersion => {
            // The sign says "not connected" only: a note says the rest.
            if signs {
                entries.push(Entry::Note(EARLIER_VERSION.to_owned()));
                entries.push(Entry::Separator);
            }
            entries.push(connect("Connect"));
            entries.push(disconnect());
        }
        AppStatus::Connecting => {
            entries.extend(run_entries(&app.run, signs));
            entries.push(cancel());
        }
        AppStatus::SigningIn => {
            entries.extend(run_entries(&app.run, signs));
            entries.push(cancel());
        }
        AppStatus::Disconnecting => {
            entries.extend(run_entries(&app.run, signs));
            entries.push(cancel());
        }
        AppStatus::Cancelling => {
            entries.extend(run_entries(&app.run, signs));
        }
    }
    Some(client_submenu(app, signs, sign, detail, entries))
}

/// The line of a client that opens its `entries`.
fn client_submenu(
    app: &AppLine,
    signs: bool,
    sign: Sign,
    detail: &str,
    entries: Vec<Entry>,
) -> Entry {
    Entry::Submenu {
        label: app.label.to_owned(),
        detail: (!signs).then(|| detail.to_owned()),
        icon: Some(Icon {
            sign: signs.then_some(sign),
            ..Icon::app(app.id)
        }),
        entries,
    }
}

/// The steps of a connected app while a run turns one of its parts on or
/// off. The part in work has the sign of the run and its check mark as it
/// will be, with what the run says under it. The other steps keep their
/// states, and their clicks wait for the end of the run. Before them: what
/// the run does that the setup does not show, such as the approval in the
/// browser.
fn part_run_entries(
    app: &AppLine,
    steps: &[Step],
    sign_in_needed: bool,
    work: &PartRun,
    signs: bool,
) -> Vec<Entry> {
    // A step of the run and a step of the setup are one step: the same
    // part, or the same label with no part.
    let same = |one: &Step, other: &Step| match (&one.part, &other.part) {
        (Some(one), Some(other)) => one == other,
        (None, None) => one.label == other.label,
        _ => false,
    };
    let in_work = |step: &Step| step.part.as_deref() == Some(work.part);
    let notes = |row: Option<&Step>| row.and_then(|row| row.note.clone()).map(Entry::Note);
    let mut entries = Vec::new();
    for row in app
        .run
        .iter()
        .filter(|row| !steps.iter().any(|step| same(step, row)))
    {
        if in_work(row) {
            entries.push(part_in_work(app.id, &row.label, Some(row), work, signs));
        } else if row.sign != Sign::Off {
            entries.push(step_entry(row, signs));
        } else {
            continue;
        }
        entries.extend(notes(Some(row)));
    }
    for step in steps {
        let row = app.run.iter().find(|row| same(step, row));
        if in_work(step) {
            entries.push(part_in_work(app.id, &step.label, row, work, signs));
            entries.extend(notes(row));
            continue;
        }
        // A step with no part that the run works on, such as the sign-in:
        // the run says its state.
        let active = row.filter(|row| {
            row.part.is_none() && matches!(row.sign, Sign::Working | Sign::Needs | Sign::Failed)
        });
        if let Some(row) = active {
            entries.push(step_entry(row, signs));
            entries.extend(notes(Some(row)));
            continue;
        }
        // The other lines wait for the end of the run: a part keeps its
        // check mark, greyed, and a sign-in that is needed only says so.
        entries.push(match switch_entry(app.id, step, signs, sign_in_needed) {
            Entry::Switch {
                label,
                sign,
                on,
                action,
                ..
            } => Entry::Switch {
                label,
                sign,
                on,
                action,
                enabled: false,
            },
            Entry::Act { label, sign, .. } if signs => Entry::Stated { label, sign },
            Entry::Act { label, .. } => Entry::Note(label),
            other => other,
        });
    }
    entries
}

/// The line of the part that a run turns on or off: the sign of work, or
/// the one of a step that needs the person or failed, and its check mark as
/// the run will leave it (as it was, once the person cancelled the run).
fn part_in_work(
    app: &'static str,
    label: &str,
    row: Option<&Step>,
    work: &PartRun,
    signs: bool,
) -> Entry {
    let sign = match row.map(|row| row.sign) {
        Some(sign @ (Sign::Needs | Sign::Failed)) => sign,
        _ => Sign::Working,
    };
    let state = match (work.cancelling, work.on) {
        (true, _) => "Cancelling…",
        (false, true) => "Turning on…",
        (false, false) => "Turning off…",
    };
    Entry::Switch {
        label: if signs {
            label.to_owned()
        } else {
            format!("{label}\t{state}")
        },
        sign,
        // Cancel takes back what the run did: the part goes back to where
        // it was.
        on: work.on != work.cancelling,
        action: Some(Action::TogglePart {
            app,
            part: work.part,
            on: !work.on,
        }),
        enabled: false,
    }
}

/// The sign and the words of the line of a client. `None`: the program
/// cannot connect it to the current deployment, so the menu does not list
/// it.
pub fn app_face(app: &AppLine) -> Option<(Sign, &'static str)> {
    Some(match &app.status {
        AppStatus::NotConnected | AppStatus::ConnectedElsewhere(_) => (Sign::Off, "Not connected"),
        AppStatus::Remembered => (Sign::Off, "Disconnected"),
        AppStatus::NotInstalled => (Sign::Missing, "Not installed"),
        AppStatus::Disabled | AppStatus::PageOnly => return None,
        AppStatus::Connected => {
            let sign_in_needed = app.setup.as_ref().is_some_and(|setup| setup.sign_in_needed);
            let words = if sign_in_needed {
                "Sign-in needed"
            } else {
                "Connected"
            };
            (connected_sign(app), words)
        }
        AppStatus::EarlierVersion => (Sign::Off, EARLIER_VERSION),
        AppStatus::Connecting => (Sign::Working, "Connecting…"),
        AppStatus::SigningIn => (Sign::Working, "Signing in…"),
        AppStatus::Disconnecting => (Sign::Working, "Disconnecting…"),
        AppStatus::Cancelling => (Sign::Working, "Cancelling…"),
    })
}

const EARLIER_VERSION: &str = "Set up by an earlier version";

/// A step and its state: its sign before its label, or its state in words
/// at the right edge.
fn step_entry(step: &Step, signs: bool) -> Entry {
    if signs {
        Entry::Stated {
            label: step.label.clone(),
            sign: step.sign,
        }
    } else {
        Entry::Note(format!("{}\t{}", step.label, step.state))
    }
}

/// A step of a connected app's setup: a part turns on or off by a click.
/// The sign-in signs in by a click while it is needed. Once it is done,
/// it is the MCP gateway part: checked, and a click does nothing.
fn switch_entry(app: &'static str, step: &Step, signs: bool, sign_in_needed: bool) -> Entry {
    let Some(part) = step
        .part
        .as_deref()
        .and_then(crate::connect::plan::Part::from_name)
    else {
        if step.label == crate::connect::status::SIGN_IN_LABEL {
            if sign_in_needed {
                return Entry::Act {
                    label: if signs {
                        SIGN_IN_ITEM.to_owned()
                    } else {
                        format!("{SIGN_IN_ITEM}\t{}", step.state)
                    },
                    sign: step.sign,
                    action: Action::SignIn { app },
                };
            }
            return Entry::Switch {
                label: if signs {
                    GATEWAY_LINE.to_owned()
                } else {
                    format!("{GATEWAY_LINE}\t{}", step.state)
                },
                sign: step.sign,
                on: true,
                action: None,
                enabled: true,
            };
        }
        return step_entry(step, signs);
    };
    let on = step.sign != Sign::Off;
    Entry::Switch {
        label: if signs {
            step.label.clone()
        } else {
            format!("{}\t{}", step.label, step.state)
        },
        sign: step.sign,
        on,
        action: Some(Action::TogglePart {
            app,
            part: part.name(),
            on: !on,
        }),
        enabled: true,
    }
}

/// The steps of a run in work, each with what is under it, then a
/// separator.
fn run_entries(steps: &[Step], signs: bool) -> Vec<Entry> {
    let mut entries = Vec::new();
    for step in steps {
        entries.push(step_entry(step, signs));
        entries.extend(step.note.clone().map(Entry::Note));
    }
    if !entries.is_empty() {
        entries.push(Entry::Separator);
    }
    entries
}

/// The button of the hosts window that adds a host, from the profile that
/// its Connect page downloads.
pub const ADD_FROM_PROFILE: &str = "Add from profile…";

/// The title of the hosts window.
pub const HOSTS_TITLE: &str = "Hosts";

/// The hosts window, ready to draw: one row for each host, then "Add from
/// profile…" and "Close". Every desktop draws it from this.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostsView {
    pub hosts: Vec<HostRow>,
    /// A text over the rows: why there are none, or why the hosts cannot
    /// be read.
    pub note: Option<String>,
    /// A run is in work: the buttons of the rows and "Add from profile…"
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
}

/// The hosts window of `state`.
pub fn hosts_view(state: &State) -> HostsView {
    let busy = in_work(state);
    let contexts = match &state.contexts {
        Contexts::Ready(contexts) => contexts,
        Contexts::Unreadable(reason) => {
            return HostsView {
                hosts: Vec::new(),
                note: Some(reason.clone()),
                busy,
            };
        }
    };
    let hosts: Vec<HostRow> = contexts
        .iter()
        .map(|context| {
            let name = context.name.clone();
            let (sign, words) = host_state(context, state);
            let toggle = if context.connected {
                (
                    "Disconnect",
                    Action::DisconnectContext { name: name.clone() },
                )
            } else if context.current {
                ("Connect", Action::ConnectContext { name: name.clone() })
            } else {
                ("Connect", Action::UseContext { name: name.clone() })
            };
            HostRow {
                shown: context.shown(),
                address: context.base_url.clone(),
                sign,
                state: words,
                toggle,
                rename: Action::RenameContext { name: name.clone() },
                remove: Action::RemoveContext { name },
            }
        })
        .collect();
    let note = hosts
        .is_empty()
        .then(|| format!("No hosts yet. Add one from its profile. Get it here: {PROFILE_SOURCE}."));
    HostsView { hosts, note, busy }
}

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

/// The lines of the MCP bridge, which is the connected deployment's: it
/// starts when the deployment connects and stops when it disconnects. A
/// deployment that is disconnected has nothing to start here.
fn bridge_entries(bridge: &Bridge, current: &ContextLine, signs: bool) -> Vec<Entry> {
    // The MCP bridge runs only with the connected deployment: while this
    // one is disconnected its lines say so, and start nothing.
    if !current.connected {
        return vec![Entry::Note(
            match bridge {
                Bridge::NotLinked => BRIDGE_NOT_SET_UP,
                Bridge::Busy => "Working…",
                Bridge::Stopped | Bridge::Running { .. } => BRIDGE_WAITS,
            }
            .to_owned(),
        )];
    }
    let start = || item("Start".to_owned(), Action::StartBridge, Mark::None);
    match bridge {
        Bridge::NotLinked => vec![
            Entry::Note(BRIDGE_NOT_SET_UP.to_owned()),
            item("Set up…".to_owned(), Action::StartBridge, Mark::None),
        ],
        // With pictures, the line of the MCP bridge has the sign of
        // "stopped" and "running": no line here says it again in words.
        Bridge::Stopped if signs => vec![start()],
        Bridge::Stopped => vec![Entry::Note("Stopped".to_owned()), start()],
        Bridge::Running { servers } => {
            let mut entries = Vec::new();
            if !signs {
                entries.push(Entry::Note(running_line(servers.as_deref())));
            } else if servers.as_ref().is_some_and(Vec::is_empty) {
                // The MCP bridge runs and has nothing to serve: the person
                // added no MCP server of this computer yet.
                entries.push(Entry::Note(NO_MCP_SERVERS.to_owned()));
            }
            for (name, state) in servers.iter().flatten() {
                entries.push(if signs {
                    Entry::Stated {
                        label: name.clone(),
                        sign: server_sign(state),
                    }
                } else {
                    Entry::Note(format!("{name}: {}", server_words(state)))
                });
            }
            entries.push(item("Stop".to_owned(), Action::StopBridge, Mark::None));
            entries
        }
        Bridge::Busy => vec![Entry::Note("Working…".to_owned())],
    }
}

/// The sign of the line of the MCP bridge.
fn bridge_sign(bridge: &Bridge, current: &ContextLine) -> Sign {
    match bridge {
        Bridge::Busy => Sign::Working,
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
/// What the lines of an MCP bridge that runs say with no MCP server: the
/// MCP bridge serves the MCP servers of this computer that the person
/// added in the deployment, and there is none. "Local", as in the name of
/// the line: the deployment itself may have many MCP servers.
const NO_MCP_SERVERS: &str = "No local MCP servers";

fn running_line(servers: Option<&[(String, String)]>) -> String {
    match servers.map(<[_]>::len) {
        None => "Running".to_owned(),
        Some(0) => "Running · no local MCP servers".to_owned(),
        Some(1) => "Running · 1 local MCP server".to_owned(),
        Some(count) => format!("Running · {count} local MCP servers"),
    }
}

/// The state of an MCP server in the words of the menu of before: the
/// names of the state file, with a space for the underscore.
fn server_words(state: &str) -> String {
    state.replace('_', " ")
}

fn update_label(version: Option<&str>) -> String {
    match version {
        Some(version) => format!("Update to {version}"),
        None => "Update".to_owned(),
    }
}

fn at_login(state: &State) -> Entry {
    item(
        "Start at login".to_owned(),
        Action::AtLogin {
            on: !state.at_login,
        },
        Mark::Check(state.at_login),
    )
}

fn quit() -> Entry {
    item("Quit".to_owned(), Action::Quit, Mark::None)
}

/// The line that opens the window of the upload of the sessions, which
/// the Dreamer of the deployment reads.
pub const DREAMER_UPLOAD: &str = "Dreamer upload";

fn item(label: String, action: Action, mark: Mark) -> Entry {
    Entry::Item {
        label,
        action: Some(action),
        mark,
        icon: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
            status,
            setup: None,
            failed_run: false,
            run: Vec::new(),
            part_run: None,
        }
    }

    /// One context, Claude Code connected, Codex not, the MCP bridge
    /// running with one MCP server.
    fn state() -> State {
        State {
            product: PRODUCT.to_owned(),
            contexts: Contexts::Ready(vec![context("acme.example.com", true)]),
            reach: Reach::Reachable,
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::Connected),
                app("codex", "Codex", AppStatus::NotConnected),
            ],
            bridge: Bridge::Running {
                servers: Some(vec![("files".to_owned(), "running".to_owned())]),
            },
            update: None,
            updating: false,
            checking: false,
            switching: false,
            busy: false,
            at_login: true,
            keeps_setups: true,
            upload: false,
            signs: false,
        }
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
                Entry::Note(text) => lines.push(format!("{indent}{text}")),
                Entry::Separator => lines.push(format!("{indent}---")),
                Entry::Item {
                    label,
                    action,
                    mark,
                    icon,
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
                    let icon = icon
                        .and_then(|icon| icon.sign)
                        .map(|sign| format!("[{sign:?}] "))
                        .unwrap_or_default();
                    lines.push(format!("{indent}{icon}{label}{mark}{action}"));
                }
                Entry::Submenu {
                    label,
                    detail,
                    icon,
                    entries,
                } => {
                    let detail = detail
                        .as_ref()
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
                Entry::Stated { label, sign } => {
                    lines.push(format!("{indent}[{sign:?}] {label}"));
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

    /// What the line of the clients says, and the lines of the clients
    /// under it, without the last one, which opens the Connect page (and
    /// the separator over it).
    fn clients(state: &State) -> (String, Vec<String>) {
        let (detail, mut entries) = clients_menu(state);
        if reconnect_line(state).is_some() {
            entries.drain(..2);
        }
        let last = entries.pop().expect("the line of the Connect page");
        assert!(
            matches!(
                &last,
                Entry::Item {
                    action: Some(Action::OpenConnectPage),
                    ..
                }
            ),
            "{last:?}"
        );
        if entries.last() == Some(&Entry::Separator) {
            entries.pop();
        }
        (detail, drawn(&entries))
    }

    /// The first line of the clients when it is "Reconnect all".
    fn reconnect_line(state: &State) -> Option<String> {
        let (_, entries) = clients_menu(state);
        drawn(&entries)
            .into_iter()
            .next()
            .filter(|line| line.starts_with("Reconnect all"))
    }

    #[test]
    fn the_top_of_the_menu_has_the_dreamer_upload_and_no_client_has_it() {
        let mut state = state();
        assert!(
            !top(&state)
                .iter()
                .any(|line| line.contains("UploadSessions"))
        );
        state.upload = true;
        let lines = top(&state);
        let bridge = lines
            .iter()
            .position(|line| line.starts_with("Local MCP bridge"))
            .expect("the line of the bridge");
        assert_eq!(lines[bridge + 1], "Dreamer upload -> UploadSessions");
        // The upload needs no client connected.
        state.apps[0].status = AppStatus::NotConnected;
        assert!(top(&state).contains(&"Dreamer upload -> UploadSessions".to_owned()));
        let (_, clients) = clients(&state);
        assert!(!clients.iter().any(|line| line.contains("UploadSessions")));
    }

    #[test]
    fn a_disconnected_deployment_has_no_upload_line() {
        let mut state = state();
        state.upload = true;
        state.contexts = Contexts::Ready(vec![ContextLine {
            connected: false,
            ..context("acme.example.com", true)
        }]);
        assert!(
            !drawn(&menu(&state))
                .iter()
                .any(|line| line.contains("UploadSessions"))
        );
    }

    /// The lines of the top of the menu, with none of what they open.
    fn top(state: &State) -> Vec<String> {
        drawn(&menu(state))
            .into_iter()
            .filter(|line| !line.starts_with(' '))
            .collect()
    }

    /// The lines behind the line of the MCP bridge.
    fn bridge_lines(state: &State) -> Vec<String> {
        menu(state)
            .into_iter()
            .find_map(|entry| match entry {
                Entry::Submenu { label, entries, .. } if label == "Local MCP bridge" => {
                    Some(drawn(&entries))
                }
                _ => None,
            })
            .expect("the MCP bridge")
    }

    fn clients_menu(state: &State) -> (String, Vec<Entry>) {
        menu(state)
            .into_iter()
            .find_map(|entry| match entry {
                Entry::Submenu { label, entries, .. } if label == "Clients" => {
                    Some((String::new(), entries))
                }
                Entry::Submenu { label, entries, .. } => label
                    .strip_prefix("Clients · ")
                    .map(|detail| (detail.to_owned(), entries)),
                _ => None,
            })
            .expect("the clients")
    }

    #[test]
    fn one_context_with_an_app_connected_and_the_bridge_running() {
        assert_eq!(
            drawn(&menu(&state())),
            [
                "acme.example.com · Connected -> DisconnectContext { name: \"acme.example.com\" }",
                "Manage hosts… -> ManageHosts",
                "---",
                "Connect all -> ConnectAll",
                "---",
                "Clients · 1 connected >",
                "    [claude-code] Claude Code | Connected >",
                "        Disconnect -> Disconnect { app: \"claude-code\" }",
                "    [codex] Codex | Not connected >",
                "        Connect -> Connect { app: \"codex\" }",
                "    ---",
                "    More clients… -> OpenConnectPage",
                "Local MCP bridge >",
                "    Running · 1 local MCP server",
                "    files: running",
                "    Stop -> StopBridge",
                "---",
                "Check for updates -> CheckForUpdates",
                "Start at login [x] -> AtLogin { on: false }",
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
            at_login: false,
            ..state()
        };
        assert_eq!(
            drawn(&menu(&state)),
            [
                "Manage hosts… -> ManageHosts",
                "---",
                "Start at login [ ] -> AtLogin { on: true }",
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
            product: "Acme AI".to_owned(),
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
                "Manage hosts… -> ManageHosts",
                "---",
            ]
        );
        // No line disconnects every client besides the host.
        assert!(!lines.iter().any(|line| line.starts_with("Disconnect all")));
        assert!(lines.contains(&"Start at login [x] -> AtLogin { on: false }".to_owned()));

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
        for waits in [switching, busy, connecting] {
            assert_eq!(
                drawn(&menu(&waits))[..3],
                [
                    "acme.example.com · Connected",
                    "staging · Disconnected",
                    "Manage hosts… -> ManageHosts",
                ]
            );
            assert!(hosts_view(&waits).busy);
        }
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
                "Manage hosts… -> ManageHosts",
                "---",
                "Start at login [x] -> AtLogin { on: false }",
                "Quit -> Quit",
            ]
        );
        assert_eq!(tooltip(&state), "Archestra\nNot connected");
        assert_eq!(health(&state), Health::NotConnected);
    }

    /// Every line of the menu and the tooltip, in every state of a
    /// deployment whose product has a name of its own, has that name and
    /// never "Archestra".
    #[test]
    fn no_line_of_the_menu_of_a_named_product_says_archestra() {
        let acme = || State {
            product: "Acme AI".to_owned(),
            ..state()
        };
        let statuses = [
            AppStatus::NotConnected,
            AppStatus::Remembered,
            AppStatus::NotInstalled,
            AppStatus::Disabled,
            AppStatus::PageOnly,
            AppStatus::Connected,
            AppStatus::ConnectedElsewhere("staging".to_owned()),
            AppStatus::EarlierVersion,
            AppStatus::Connecting,
            AppStatus::Cancelling,
            AppStatus::SigningIn,
            AppStatus::Disconnecting,
        ];
        let mut states = vec![acme()];
        states.extend(statuses.into_iter().map(|status| State {
            apps: vec![app("claude-code", "Claude Code", status)],
            ..acme()
        }));
        states.extend(
            [
                Bridge::NotLinked,
                Bridge::Stopped,
                Bridge::Running { servers: None },
                Bridge::Busy,
            ]
            .into_iter()
            .map(|bridge| State { bridge, ..acme() }),
        );
        states.extend(
            [Reach::Unknown, Reach::Unreachable]
                .into_iter()
                .map(|reach| State { reach, ..acme() }),
        );
        states.extend([
            State {
                update: Some(Some("9.9.9".to_owned())),
                ..acme()
            },
            State {
                update: Some(None),
                updating: true,
                ..acme()
            },
            State {
                contexts: Contexts::Ready(vec![
                    context("acme.example.com", true),
                    context("staging.example.com", false),
                ]),
                ..acme()
            },
            State {
                contexts: Contexts::Ready(vec![
                    context("acme.example.com", true),
                    context("staging.example.com", false),
                ]),
                switching: true,
                busy: true,
                ..acme()
            },
            State {
                busy: true,
                at_login: false,
                ..acme()
            },
        ]);
        for state in &states {
            // The text of a line ends before the name of its action.
            for line in drawn(&menu(state)) {
                let text = line.split(" -> ").next().unwrap_or_default();
                assert!(!text.contains(PRODUCT), "{text}\n{state:?}");
            }
            let tooltip = tooltip(state);
            assert!(tooltip.starts_with("Acme AI\n"), "{tooltip}");
            assert!(!tooltip.contains(PRODUCT), "{tooltip}");
        }
    }

    #[test]
    fn a_line_of_a_command_names_the_product_of_the_deployment() {
        assert_eq!(
            branded("Not approved in Archestra.", "Acme AI"),
            "Not approved in Acme AI."
        );
        assert_eq!(
            branded(
                "Archestra serves no program; ask Archestra's admin.",
                "Acme AI"
            ),
            "Acme AI serves no program; ask Acme AI's admin."
        );
        // Only the word: a name with it inside, a path and the command stay.
        let kept = "ArchestraTray in ~/.archestra, run `archestra update`";
        assert_eq!(branded(kept, "Acme AI"), kept);
        assert_eq!(branded("To Archestra.", PRODUCT), "To Archestra.");
        assert_eq!(
            branded("To Archestra.", "Archestra Pro"),
            "To Archestra Pro."
        );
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
                "Manage hosts… -> ManageHosts",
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
        let (detail, lines) = clients(&disconnected);
        assert_eq!(detail, "None connected");
        assert_eq!(
            lines,
            [
                "[claude-code] Claude Code | Disconnected >",
                "    Connect -> Connect { app: \"claude-code\" }",
                "[codex] Codex | Not connected >",
                "    Connect -> Connect { app: \"codex\" }",
            ]
        );
        // "Connect all" connects it with every client; a click on the
        // host connects it with the clients that it had. Its MCP bridge
        // stopped with it, and has nothing to start: it starts when the
        // deployment connects.
        assert_eq!(
            top(&disconnected)[4..8],
            [
                "Connect all -> ConnectAll",
                "---",
                "Clients · None connected >",
                "Local MCP bridge >",
            ]
        );
        // A disconnected deployment that had no client has none to bring
        // back.
        let had_none = State {
            apps: vec![app("codex", "Codex", AppStatus::NotConnected)],
            ..disconnected.clone()
        };
        assert_eq!(top(&had_none)[4..6], ["Connect all -> ConnectAll", "---"]);
        // Until a check of the deployment answers, the menu cannot tell the
        // clients of its Connect page apart: "Connect all" waits, as for a
        // connected deployment.
        for reach in [Reach::Unknown, Reach::Unreachable] {
            let unanswered = State {
                reach,
                ..disconnected.clone()
            };
            assert_eq!(top(&unanswered)[4], "Connect all");
        }
        for (bridge, line) in [
            // A connect starts no bridge that was never set up.
            (Bridge::NotLinked, "Not set up on this computer"),
            (Bridge::Stopped, "Stopped · starts when you connect"),
            (
                Bridge::Running { servers: None },
                "Stopped · starts when you connect",
            ),
            (Bridge::Busy, "Working…"),
        ] {
            let state = State {
                bridge,
                ..disconnected.clone()
            };
            assert_eq!(bridge_lines(&state), [line]);
        }
    }

    /// "Connect all" stands at the top of the menu, over the line of the
    /// clients, always: with nothing to do it is a line that only says
    /// something, and so it is while a run is in work. "Reconnect all" is
    /// the first line of the clients only while a client has a reason to
    /// connect again: nobody reconnects what is connected and whole. No
    /// line disconnects them all: the click on the host does.
    #[test]
    fn the_lines_for_all_clients_are_always_at_the_top() {
        let with = |apps: Vec<AppLine>| State { apps, ..state() };
        let connected = || app("claude-code", "Claude Code", AppStatus::Connected);
        // The lines for all the clients, which stand over the line of the
        // clients.
        let all = |state: &State| -> Vec<String> {
            let top = top(state);
            let at = top
                .iter()
                .position(|line| line.starts_with("Connect all"))
                .expect("the lines for all the clients");
            let lines: Vec<String> = top[at..]
                .iter()
                .take_while(|line| *line != "---")
                .cloned()
                .collect();
            assert!(
                top[at + lines.len() + 1].starts_with("Clients · "),
                "{top:?}"
            );
            lines
        };
        let connect_all = |state: &State| all(state)[0] == "Connect all -> ConnectAll";
        // The line is there with something to do, and not there at all
        // without: a greyed "Reconnect all" asks what there is to repair.
        let reconnect_all = |state: &State| {
            assert_eq!(all(state).len(), 1);
            match reconnect_line(state) {
                Some(line) => {
                    assert_eq!(line, "Reconnect all -> ReconnectAll");
                    true
                }
                None => false,
            }
        };
        // The line of the connected host only disconnects it.
        let repeats = |state: &State| {
            drawn(&menu(state))[0]
                != "acme.example.com · Connected -> DisconnectContext { name: \"acme.example.com\" }"
        };
        // Every client is connected and its setup is whole: nothing to
        // connect, and nothing to connect again.
        let state = with(vec![connected()]);
        assert_eq!(all(&state), ["Connect all"]);
        assert!(!reconnect_all(&state) && !repeats(&state));
        // A connected client with a reason to be set up again: a step of
        // its setup needs the person or failed, or its last run failed.
        let unfinished = with(vec![AppLine {
            setup: Some(setup("Signed in", true)),
            ..connected()
        }]);
        let failed = with(vec![AppLine {
            failed_run: true,
            ..connected()
        }]);
        for state in [&unfinished, &failed] {
            assert!(!connect_all(state) && reconnect_all(state) && !repeats(state));
        }
        // A setup with every step done is no reason.
        let whole = with(vec![AppLine {
            setup: Some(Setup {
                steps: vec![Step::of("Tools", "Connected", Sign::On)],
                sign_in_needed: false,
                needs_person: false,
            }),
            ..connected()
        }]);
        assert!(!reconnect_all(&whole) && !repeats(&whole));
        // None is connected, and the deployment remembers none.
        let state = with(vec![app("codex", "Codex", AppStatus::NotConnected)]);
        assert_eq!(all(&state), ["Connect all -> ConnectAll"]);
        assert!(!repeats(&state));
        // Until a check of the deployment answers, the menu does not know
        // which clients it sets up on its Connect page only: such a client
        // looks unconnected, and "Connect all" would find nothing to do.
        for reach in [Reach::Unknown, Reach::Unreachable] {
            assert!(
                !connect_all(&State {
                    reach,
                    ..state.clone()
                }),
                "{reach:?}"
            );
        }
        // One that the deployment remembers connects with the others, or
        // again alone.
        let state = with(vec![app("codex", "Codex", AppStatus::Remembered)]);
        assert!(connect_all(&state) && reconnect_all(&state) && !repeats(&state));
        // A deployment that keeps no setup connects none again.
        let keeps_none = State {
            keeps_setups: false,
            upload: false,
            ..failed.clone()
        };
        assert_eq!(all(&keeps_none), ["Connect all"]);
        assert!(!repeats(&keeps_none));
        // Nothing to connect for any.
        let nothing = with(vec![
            app("cursor", "Cursor", AppStatus::NotInstalled),
            app("pi", "Pi", AppStatus::Disabled),
            app("goose", "Goose", AppStatus::PageOnly),
        ]);
        assert!(!connect_all(&nothing) && !reconnect_all(&nothing) && !repeats(&nothing));
        // A greyed "Connect all" stands over no client that it could not
        // connect: the menu lists none of those.
        let page_only = with(vec![
            connected(),
            app("cursor", "Cursor", AppStatus::PageOnly),
            app("pi", "Pi", AppStatus::Disabled),
        ]);
        assert!(!connect_all(&page_only));
        assert_eq!(
            clients(&page_only).1[0],
            "[claude-code] Claude Code | Connected >"
        );
        assert!(
            !drawn(&clients_menu(&page_only).1)
                .iter()
                .any(|line| line.contains("Cursor") || line.contains("Pi")),
        );
        // The lines of the clients are the clients only.
        assert_eq!(
            clients(&with(vec![connected()])).1[0],
            "[claude-code] Claude Code | Connected >"
        );
        // While a run is in work, no line for all the clients does
        // anything.
        for in_work in [
            State {
                busy: true,
                ..with(vec![app("codex", "Codex", AppStatus::NotConnected)])
            },
            State {
                switching: true,
                ..with(vec![app("codex", "Codex", AppStatus::NotConnected)])
            },
            with(vec![
                app("claude-code", "Claude Code", AppStatus::NotConnected),
                app("codex", "Codex", AppStatus::Cancelling),
            ]),
        ] {
            assert_eq!(all(&in_work), ["Connect all"]);
        }
    }

    /// A client of a run that the person cancelled has no second Cancel:
    /// the run takes back what it did, and ends by itself.
    #[test]
    fn a_client_of_a_cancelled_run_has_no_second_cancel() {
        let state = State {
            apps: vec![app("codex", "Codex", AppStatus::Cancelling)],
            ..state()
        };
        let (detail, lines) = clients(&state);
        assert_eq!(detail, "Working…");
        assert_eq!(lines, ["[codex] Codex | Cancelling… >",]);
    }

    /// "Add from profile…" says where a profile comes from, for a desktop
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
        let view = hosts_view(&two);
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
            }
        );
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
        assert!(hosts_view(&busy).busy);
        // No host yet: the window says where one comes from.
        let none = State {
            contexts: Contexts::Ready(Vec::new()),
            ..state()
        };
        let view = hosts_view(&none);
        assert!(view.hosts.is_empty());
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
        assert_eq!(
            hosts_view(&unreadable).note.as_deref(),
            Some("contexts.json is broken")
        );
    }

    #[test]
    fn each_status_of_an_app_has_its_line_and_its_actions() {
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
        let (detail, lines) = clients(&state);
        assert_eq!(detail, "Working…");
        assert_eq!(
            lines,
            [
                "[claude-code] Claude Code | Not connected >",
                "    Connected to staging",
                "    ---",
                "    Connect -> Connect { app: \"claude-code\" }",
                "    Disconnect -> Disconnect { app: \"claude-code\" }",
                "[codex] Codex | Connecting… >",
                "    Cancel -> Cancel { app: \"codex\" }",
                "[cursor] Cursor | Disconnecting… >",
                "    Cancel -> Cancel { app: \"cursor\" }",
                "[pi] Pi | Set up by an earlier version >",
                "    Connect -> Connect { app: \"pi\" }",
                "    Disconnect -> Disconnect { app: \"pi\" }",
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
        let (detail, lines) = clients(&state);
        assert_eq!(detail, "None connected");
        assert_eq!(
            lines[..5],
            [
                "[claude-code] Claude Code | Not connected >",
                "    Connected to 127.0.0.1:3611",
                "    ---",
                "    Connect -> Connect { app: \"claude-code\" }",
                "    Disconnect -> Disconnect { app: \"claude-code\" }",
            ]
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
        assert_eq!(hosts_view(&state).hosts[1].address, "http://127.0.0.1:3611");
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
        assert_eq!(hosts_view(&named).hosts[0].address, "http://127.0.0.1:3611");
        let state = State {
            contexts: Contexts::Ready(vec![local(true)]),
            ..state
        };
        assert_eq!(tooltip(&state), "Archestra\nConnected to 127.0.0.1:3611");
    }

    /// A menu that draws pictures says each state with its sign, before
    /// the label, and has no word for it: the deployment of the first line
    /// and each deployment, the clients and each client, each step, the MCP
    /// bridge and each of its servers. One state has words too: an
    /// Archestra that does not answer.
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
                "Manage hosts… -> ManageHosts",
                "---",
                "Connect all -> ConnectAll",
                "---",
                "[On] Clients >",
                "    [claude-code On] Claude Code >",
                "        Disconnect -> Disconnect { app: \"claude-code\" }",
                "    [codex Off] Codex >",
                "        Connect -> Connect { app: \"codex\" }",
                "    ---",
                "    More clients… -> OpenConnectPage",
                "[On] Local MCP bridge >",
                "    [On] files",
                "    Stop -> StopBridge",
                "---",
                "Check for updates -> CheckForUpdates",
                "Start at login [x] -> AtLogin { on: false }",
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
        // The MCP bridge of a deployment that is disconnected is off.
        assert!(lines.contains(&"[Off] Local MCP bridge >".to_owned()));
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
            // The line of the client, after "Reconnect all" when there is
            // one.
            let lines = clients(&state).1;
            let line = top(&state)
                .iter()
                .find(|line| line.ends_with("Clients >"))
                .expect("the clients")
                .clone();
            (line, lines[0].clone())
        };
        let of = |clients: &str, client: &str| (clients.to_owned(), client.to_owned());
        assert_eq!(
            line(AppStatus::Connected, None),
            of("[On] Clients >", "[codex On] Codex >")
        );
        assert_eq!(
            line(AppStatus::Connected, Some(setup("Needed", false))),
            of("[Needs] Clients >", "[codex Needs] Codex >")
        );
        // A step that needs the person, with the sign-in done: the client
        // is no greener than its steps. A step that failed is red.
        assert_eq!(
            line(AppStatus::Connected, Some(setup("Signed in", true))),
            of("[Needs] Clients >", "[codex Needs] Codex >")
        );
        let mut failed = setup("Signed in", true);
        failed.steps[0] = Step::of("Tools", "Failed", Sign::Failed);
        assert_eq!(
            line(AppStatus::Connected, Some(failed)),
            of("[Failed] Clients >", "[codex Failed] Codex >")
        );
        for status in [
            AppStatus::NotConnected,
            AppStatus::Remembered,
            AppStatus::ConnectedElsewhere("staging".to_owned()),
            AppStatus::EarlierVersion,
        ] {
            assert_eq!(
                line(status, None),
                of("[Off] Clients >", "[codex Off] Codex >")
            );
        }
        assert_eq!(
            line(AppStatus::NotInstalled, None),
            of("[Off] Clients >", "[codex Missing] Codex >")
        );
        for status in [
            AppStatus::Connecting,
            AppStatus::Cancelling,
            AppStatus::SigningIn,
            AppStatus::Disconnecting,
        ] {
            assert_eq!(
                line(status, None),
                of("[Working] Clients >", "[codex Working] Codex >")
            );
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
                        note: Some("Check that the page shows the code ABCD-1234.".to_owned()),
                        ..Step::of("Approval in the browser", "Waiting for you", Sign::Working)
                    }],
                    ..app("codex", "Codex", AppStatus::Connecting)
                },
                app("cursor", "Cursor", AppStatus::EarlierVersion),
            ],
            ..state()
        });
        assert_eq!(
            clients(&steps).1,
            [
                "[claude-code Needs] Claude Code >",
                "    [On] Tools",
                "    [Needs] Plugins",
                "    [Needs] Sign in to the MCP gateway -> SignIn { app: \"claude-code\" }",
                "    ---",
                "    Disconnect -> Disconnect { app: \"claude-code\" }",
                "[codex Working] Codex >",
                "    [Working] Approval in the browser",
                "    Check that the page shows the code ABCD-1234.",
                "    ---",
                "    Cancel -> Cancel { app: \"codex\" }",
                // The sign says "not connected" only: a note says the rest.
                "[cursor Off] Cursor >",
                "    Set up by an earlier version",
                "    ---",
                "    Connect -> Connect { app: \"cursor\" }",
                "    Disconnect -> Disconnect { app: \"cursor\" }",
            ]
        );

        // A sign-in that is done is the MCP gateway part: its sign and a
        // check mark, as the parts above it, and a click does nothing.
        let signed_in = signed(State {
            apps: vec![AppLine {
                setup: Some(setup("Signed in", true)),
                ..app("claude-code", "Claude Code", AppStatus::Connected)
            }],
            ..state()
        });
        assert_eq!(
            clients(&signed_in).1[..4],
            [
                "[claude-code Needs] Claude Code >",
                "    [On] Tools",
                "    [Needs] Plugins",
                "    [x] [On] MCP gateway",
            ]
        );

        // The MCP bridge: its sign, and the sign of each server.
        let bridge = |bridge: Bridge| {
            let state = signed(State { bridge, ..state() });
            let line = top(&state)
                .into_iter()
                .find(|line| line.ends_with("Local MCP bridge >"))
                .expect("the MCP bridge");
            (line, bridge_lines(&state))
        };
        let servers = |servers: &[(&str, &str)]| Bridge::Running {
            servers: Some(
                servers
                    .iter()
                    .map(|(name, state)| ((*name).to_owned(), (*state).to_owned()))
                    .collect(),
            ),
        };
        let (line, lines) = bridge(servers(&[
            ("files", "running"),
            ("git", "starting"),
            ("db", "failed"),
            ("mail", "no_command"),
            ("old", "stopped"),
        ]));
        assert_eq!(line, "[On] Local MCP bridge >");
        assert_eq!(
            lines[..5],
            [
                "[On] files",
                "[Working] git",
                "[Failed] db",
                "[Needs] mail",
                "[Off] old"
            ]
        );
        assert_eq!(bridge(servers(&[])).1[0], "No local MCP servers");
        let (line, lines) = bridge(Bridge::Stopped);
        assert_eq!(line, "[Off] Local MCP bridge >");
        assert_eq!(lines, ["Start -> StartBridge"]);
        assert_eq!(bridge(Bridge::Busy).0, "[Working] Local MCP bridge >");
        assert_eq!(bridge(Bridge::NotLinked).0, "[Off] Local MCP bridge >");
    }

    /// The clients are the ones that the program connects to the current
    /// deployment. One that this computer does not have opens the page
    /// that installs it. One that the deployment does not offer, or sets up
    /// on its Connect page only, has no line: the last line opens the
    /// Connect page, where the other clients are set up.
    #[test]
    fn a_client_that_the_program_cannot_connect_here_has_no_line() {
        let state = State {
            product: "Acme AI".to_owned(),
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::NotConnected),
                app("opencode", "OpenCode", AppStatus::NotInstalled),
                app("chatgpt", "ChatGPT", AppStatus::PageOnly),
                app("kilo", "Kilo Code", AppStatus::Disabled),
            ],
            ..state()
        };
        let (detail, entries) = clients_menu(&state);
        assert_eq!(detail, "None connected");
        assert_eq!(
            drawn(&entries),
            [
                "[claude-code] Claude Code | Not connected >",
                "    Connect -> Connect { app: \"claude-code\" }",
                "[opencode] OpenCode | Not installed >",
                "    Install -> Install { app: \"opencode\" }",
                "---",
                "More clients… -> OpenConnectPage",
            ]
        );

        // No client that the program connects here: the line of the
        // Connect page alone, under no separator.
        let none = State {
            product: PRODUCT.to_owned(),
            apps: vec![
                app("chatgpt", "ChatGPT", AppStatus::PageOnly),
                app("kilo", "Kilo Code", AppStatus::Disabled),
            ],
            ..state
        };
        assert_eq!(
            drawn(&clients_menu(&none).1),
            ["More clients… -> OpenConnectPage"]
        );
    }

    /// A setup whose sign-in has the word `sign_in`; `signed_in` says
    /// whether it is done, apart from its word.
    fn setup(sign_in: &str, signed_in: bool) -> Setup {
        Setup {
            steps: vec![
                Step::of("Tools", "Connected", Sign::On),
                Step::of("Plugins", "Needs a step", Sign::Needs),
                Step::of(
                    "Sign-in to the MCP gateway",
                    sign_in,
                    if signed_in { Sign::On } else { Sign::Needs },
                ),
            ],
            sign_in_needed: !signed_in,
            needs_person: true,
        }
    }

    /// Each part of a connected app's setup is a switch: a click on a part
    /// that is on turns it off, and one on a part that is off turns it on.
    /// The sign-in is no part: once done, it is the MCP gateway, checked,
    /// and a click does nothing. The overview that `archestra status`
    /// prints has the same lines.
    #[test]
    fn the_parts_of_a_connected_app_turn_on_and_off_by_a_click() {
        let connected = State {
            apps: vec![AppLine {
                setup: Some(Setup {
                    steps: vec![
                        Step::of("Tools", "Connected", Sign::On).for_part("tools"),
                        Step::of("LLM proxy", "Off", Sign::Off).for_part("proxy"),
                        Step::of("Sign-in to the MCP gateway", "Signed in", Sign::On),
                    ],
                    ..Setup::default()
                }),
                ..app("claude-code", "Claude Code", AppStatus::Connected)
            }],
            ..state()
        };
        assert_eq!(
            clients(&connected).1[..4],
            [
                "[claude-code] Claude Code | Connected >",
                "    [x] [On] Tools\tConnected -> TogglePart { app: \"claude-code\", part: \"tools\", on: false }",
                "    [ ] [Off] LLM proxy\tOff -> TogglePart { app: \"claude-code\", part: \"proxy\", on: true }",
                "    [x] [On] MCP gateway\tSigned in",
            ]
        );

        let overview = overview(&connected);
        let claude = &overview.clients.as_ref().expect("clients").lines[0];
        assert_eq!(
            (claude.id, claude.state.as_str()),
            (Some("claude-code"), "Connected")
        );
        let steps: Vec<(&str, &str, Sign, Option<&str>)> = claude
            .lines
            .iter()
            .map(|line| {
                (
                    line.label.as_str(),
                    line.state.as_str(),
                    line.sign,
                    line.part.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            steps,
            [
                ("Tools", "Connected", Sign::On, Some("tools")),
                ("LLM proxy", "Off", Sign::Off, Some("proxy")),
                ("Sign-in to the MCP gateway", "Signed in", Sign::On, None),
            ]
        );
    }

    /// A run that turns one part on or off leaves the app connected: its
    /// line keeps the sign of its setup, and its other parts keep their
    /// states and check marks. The part in work has the sign of work and
    /// its check mark as the run will leave it. The other parts wait for
    /// the end of the run, and Cancel takes the place of Disconnect.
    #[test]
    fn a_part_in_work_leaves_the_rest_of_the_app_as_it_is() {
        let steps = vec![
            Step::of("Tools", "Connected", Sign::On).for_part("tools"),
            Step::of("LLM proxy", "Connected", Sign::On).for_part("proxy"),
            Step::of("Skills", "Off", Sign::Off).for_part("skills"),
            Step::of("Launch check", "Connected", Sign::On).for_part("launch"),
            Step::of("Sign-in to the MCP gateway", "Signed in", Sign::On),
        ];
        // What the run says of its steps: the ones that it does not do wait.
        let run = vec![
            Step::of("Tools", "Connected", Sign::On).for_part("tools"),
            Step::of("LLM proxy", "Connected", Sign::On).for_part("proxy"),
            Step {
                note: Some("Approve it in the browser.".to_owned()),
                ..Step::of("Skills", "Connecting…", Sign::Working).for_part("skills")
            },
            Step::of("Launch check", "Waiting", Sign::Off).for_part("launch"),
            Step::of("Sign-in to the MCP gateway", "Waiting", Sign::Off),
        ];
        let turning_on = |cancelling: bool| State {
            apps: vec![AppLine {
                setup: Some(Setup {
                    steps: steps.clone(),
                    ..Setup::default()
                }),
                run: run.clone(),
                part_run: Some(PartRun {
                    part: "skills",
                    on: true,
                    cancelling,
                }),
                ..app("claude-code", "Claude Code", AppStatus::Connected)
            }],
            ..state()
        };
        assert_eq!(
            clients(&turning_on(false)).1,
            [
                "[claude-code] Claude Code | Connected >",
                "    [x] [On] Tools\tConnected (waits)",
                "    [x] [On] LLM proxy\tConnected (waits)",
                "    [x] [Working] Skills\tTurning on… (waits)",
                "    Approve it in the browser.",
                "    [x] [On] Launch check\tConnected (waits)",
                "    [x] [On] MCP gateway\tSigned in (waits)",
                "    ---",
                "    Cancel -> Cancel { app: \"claude-code\" }",
            ]
        );
        // Cancelled: the run takes itself back, with no second Cancel, and
        // the part shows the state that it goes back to.
        assert_eq!(
            clients(&turning_on(true)).1[3..],
            [
                "    [ ] [Working] Skills\tCancelling… (waits)",
                "    Approve it in the browser.",
                "    [x] [On] Launch check\tConnected (waits)",
                "    [x] [On] MCP gateway\tSigned in (waits)",
            ]
        );
        // A cancelled turn-off goes back to on.
        let mut turning_off = turning_on(true);
        let off = turning_off.apps[0].part_run.as_mut().expect("the run");
        (off.part, off.on) = ("proxy", false);
        assert_eq!(
            clients(&turning_off).1[2],
            "    [x] [Working] LLM proxy\tCancelling… (waits)"
        );
        // The last part that turns off takes the app off before the run
        // ends: with no receipt, the line still shows the run and Cancel.
        let last = State {
            apps: vec![AppLine {
                run: vec![Step::of("Tools", "Disconnecting…", Sign::Working).for_part("tools")],
                part_run: Some(PartRun {
                    part: "tools",
                    on: false,
                    cancelling: false,
                }),
                ..app("claude-code", "Claude Code", AppStatus::NotConnected)
            }],
            ..state()
        };
        assert_eq!(
            clients(&last).1,
            [
                "[claude-code] Claude Code | Disconnecting… >",
                "    [ ] [Working] Tools\tTurning off… (waits)",
                "    ---",
                "    Cancel -> Cancel { app: \"claude-code\" }",
            ]
        );
        // A sign-in that is needed only says so until the run ends: its
        // click waits, as the parts do.
        let mut needed = turning_on(false);
        let setup = needed.apps[0].setup.as_mut().expect("the setup");
        setup.sign_in_needed = true;
        setup.steps[4] = Step::of("Sign-in to the MCP gateway", "Needed", Sign::Needs);
        assert_eq!(clients(&needed).1[6], format!("    {SIGN_IN_ITEM}\tNeeded"));
        // With pictures: the logo keeps the sign of the connected app.
        let mut pictured = turning_on(false);
        pictured.signs = true;
        let (_, entries) = clients_menu(&pictured);
        let Some(Entry::Submenu { icon, .. }) = entries.first() else {
            panic!("the line of the client: {entries:?}");
        };
        assert_eq!(icon.and_then(|icon| icon.sign), Some(Sign::On));
        // The line of the clients says that a run is in work.
        assert_eq!(clients(&turning_on(false)).0, "Working…");
    }

    /// The menu of a connected app lists each step of its setup with its
    /// state. The line of the sign-in signs in while it is not done: no
    /// second line offers it.
    #[test]
    fn a_connected_app_shows_its_steps_and_the_sign_in_that_is_needed() {
        let connected = State {
            apps: vec![
                AppLine {
                    setup: Some(setup("Needed", false)),
                    ..app("claude-code", "Claude Code", AppStatus::Connected)
                },
                AppLine {
                    setup: Some(setup("Signed in", true)),
                    ..app("codex", "Codex", AppStatus::Connected)
                },
                AppLine {
                    setup: Some(setup("Failed", false)),
                    ..app(
                        "cursor",
                        "Cursor",
                        AppStatus::ConnectedElsewhere("staging".to_owned()),
                    )
                },
            ],
            ..state()
        };
        let (detail, lines) = clients(&connected);
        assert_eq!(detail, "Sign-in needed");
        assert_eq!(
            lines[..16],
            [
                "[claude-code] Claude Code | Sign-in needed >",
                "    Tools\tConnected",
                "    Plugins\tNeeds a step",
                "    [Needs] Sign in to the MCP gateway\tNeeded -> SignIn { app: \"claude-code\" }",
                "    ---",
                "    Disconnect -> Disconnect { app: \"claude-code\" }",
                "[codex] Codex | Connected >",
                "    Tools\tConnected",
                "    Plugins\tNeeds a step",
                "    [x] [On] MCP gateway\tSigned in",
                "    ---",
                "    Disconnect -> Disconnect { app: \"codex\" }",
                "[cursor] Cursor | Not connected >",
                "    Connected to staging",
                "    ---",
                "    Connect -> Connect { app: \"cursor\" }",
            ]
        );

        // A setup with every step done: its lines say it all.
        let done = State {
            apps: vec![AppLine {
                setup: Some(Setup {
                    steps: vec![Step::of("Tools", "Connected", Sign::On)],
                    ..Setup::default()
                }),
                ..app("claude-code", "Claude Code", AppStatus::Connected)
            }],
            ..state()
        };
        assert_eq!(
            clients(&done).1,
            [
                "[claude-code] Claude Code | Connected >",
                "    Tools\tConnected",
                "    ---",
                "    Disconnect -> Disconnect { app: \"claude-code\" }",
            ]
        );

        // A setup of before keeps no steps; a run that failed has a window.
        let others = State {
            apps: vec![
                AppLine {
                    setup: Some(Setup::default()),
                    ..app("claude-code", "Claude Code", AppStatus::Connected)
                },
                AppLine {
                    failed_run: true,
                    ..app("codex", "Codex", AppStatus::NotConnected)
                },
                app("cursor", "Cursor", AppStatus::SigningIn),
            ],
            ..state()
        };
        assert_eq!(
            clients(&others).1,
            [
                "[claude-code] Claude Code | Connected >",
                "    Disconnect -> Disconnect { app: \"claude-code\" }",
                "[codex] Codex | Not connected >",
                "    Connect -> Connect { app: \"codex\" }",
                "[cursor] Cursor | Signing in… >",
                "    Cancel -> Cancel { app: \"cursor\" }",
            ]
        );
    }

    #[test]
    fn the_bridge_running_stopped_not_linked_and_busy() {
        let bridge_lines = |bridge: Bridge| bridge_lines(&State { bridge, ..state() });
        assert_eq!(
            bridge_lines(Bridge::Running {
                servers: Some(vec![
                    ("files".to_owned(), "running".to_owned()),
                    ("matlab".to_owned(), "failed".to_owned()),
                    ("notes".to_owned(), "no_command".to_owned()),
                ]),
            }),
            [
                "Running · 3 local MCP servers",
                "files: running",
                "matlab: failed",
                "notes: no command",
                "Stop -> StopBridge",
            ]
        );
        assert_eq!(
            bridge_lines(Bridge::Running { servers: None })[0],
            "Running"
        );
        assert_eq!(
            bridge_lines(Bridge::Running {
                servers: Some(Vec::new()),
            })[0],
            "Running · no local MCP servers"
        );
        assert_eq!(
            bridge_lines(Bridge::Stopped),
            ["Stopped", "Start -> StartBridge"]
        );
        // Not linked: the set-up links it.
        assert_eq!(
            bridge_lines(Bridge::NotLinked),
            ["Not set up on this computer", "Set up… -> StartBridge"]
        );
        assert_eq!(bridge_lines(Bridge::Busy), ["Working…"]);
    }

    #[test]
    fn an_update_that_waits_and_an_archestra_that_does_not_answer() {
        let state = State {
            update: Some(Some("0.3.1".to_owned())),
            reach: Reach::Unreachable,
            ..state()
        };
        let lines = drawn(&menu(&state));
        assert_eq!(
            lines[0],
            "acme.example.com · Can't reach -> DisconnectContext { name: \"acme.example.com\" }"
        );
        assert_eq!(health(&state), Health::Failed);
        let tail = &lines[lines.len() - 4..];
        assert_eq!(
            tail,
            [
                "---",
                "Update to 0.3.1 -> Update",
                "Start at login [x] -> AtLogin { on: false }",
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
            "acme.example.com · Connecting… -> DisconnectContext { name: \"acme.example.com\" }"
        );
        assert_eq!(
            tooltip(&asking),
            "Archestra\nConnecting to acme.example.com…"
        );
        assert_eq!(health(&asking), Health::Connecting);

        // Archestra does not name the version; while it runs, no click.
        let unnamed = State {
            update: Some(None),
            ..state.clone()
        };
        assert!(drawn(&menu(&unnamed)).contains(&"Update -> Update".to_owned()));
        let updating = State {
            updating: true,
            ..state
        };
        let lines = drawn(&menu(&updating));
        assert!(lines.contains(&"Updating…".to_owned()));
        assert!(!lines.iter().any(|line| line.ends_with("-> Update")));
    }

    /// One line for the update: the check that the person asks for, and in
    /// its place the update that the check of every minute found.
    #[test]
    fn check_for_updates_is_there_until_an_update_is_offered() {
        let update_lines = |state: &State| -> Vec<String> {
            top(state)
                .into_iter()
                .filter(|line| line.contains("pdat"))
                .collect()
        };
        assert_eq!(
            update_lines(&state()),
            ["Check for updates -> CheckForUpdates"]
        );
        let found = State {
            update: Some(Some("0.3.1".to_owned())),
            ..state()
        };
        assert_eq!(update_lines(&found), ["Update to 0.3.1 -> Update"]);
        // While it asks, and while the update runs: a line that only says
        // so.
        let checking = State {
            checking: true,
            ..state()
        };
        assert_eq!(update_lines(&checking), ["Checking for updates…"]);
        let updating = State {
            updating: true,
            ..found
        };
        assert_eq!(update_lines(&updating), ["Updating…"]);
        // With no current deployment there is no Archestra to ask.
        let none = State {
            contexts: Contexts::Ready(vec![context("staging", false)]),
            ..state()
        };
        assert_eq!(update_lines(&none), Vec::<String>::new());
    }

    #[test]
    fn contexts_that_cannot_be_read_leave_the_login_entry_and_quit() {
        let state = State {
            contexts: Contexts::Unreadable("A newer archestra wrote the contexts.".to_owned()),
            ..state()
        };
        assert_eq!(
            drawn(&menu(&state)),
            [
                "A newer archestra wrote the contexts.",
                "---",
                "Start at login [x] -> AtLogin { on: false }",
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
