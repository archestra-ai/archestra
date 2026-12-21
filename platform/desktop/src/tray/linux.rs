//! The tray icon on Linux: a StatusNotifierItem on the session bus, with a
//! `com.canonical.dbusmenu` menu. The desktop draws both in its own theme
//! and at its own scale: the panel takes the pixmap of the size it needs,
//! and the menu is a menu of the panel. KDE Plasma has the watcher of these
//! items; GNOME has it with its AppIndicator extension (Ubuntu turns it on).
//! A desktop with none has no tray: `archestra tray` says so, and a link
//! follows its own way ([`desktop::follow_here`]).
//!
//! The menu, the actions, the snapshot, the hand-over and the status of a
//! run are the code of every system; questions, notices and the steps of a
//! run are notifications and the dialogs of the desktop's helper
//! ([`desktop`]). The D-Bus client is zbus, in Rust: the program links
//! nothing from the system.

mod desktop;
mod menu;

use std::collections::HashSet;
use std::future::Future;
use std::io::{self, IsTerminal};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::mpsc::UnboundedSender;
use tracing::{debug, info, warn};
use zbus::export::futures_core::Stream;
use zbus::object_server::SignalEmitter;
use zbus::{Connection, MatchRule, MessageStream, OwnedVariant};

use self::desktop::Screen;
pub(super) use self::desktop::{follow_here, open_terminal, tell};
use self::menu::{ITEM_PATH, Item, MENU_PATH, Menu, MenuState, Update};
use super::actions::{self, After, Runs, Seams};
use super::badge;
use super::brand;
use super::child::ChildProgram;
use super::freedesktop::{self, Ids, Pixmap};
use super::handover::{Listener, Message};
use super::model::{self, Action, Health};
use super::sessions_watch::Watch;
use super::snapshot::{self, Asked, Check, Face, Sources};
use super::{START_WAIT, TrayArgs};
use crate::connect::SystemRunner;
use crate::connect::paths::Environment;
use crate::contexts::{self, OsBridge};

/// The icon, in each size that a panel asks for.
const PIXMAPS: &[u8] = include_bytes!("../../assets/archestra-tray.pixmaps");

const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const WATCHER_PATH: &str = "/StatusNotifierWatcher";
const BUS: &str = "org.freedesktop.DBus";
const BUS_PATH: &str = "/org/freedesktop/DBus";
/// How long the question "does this desktop have a tray?" may take.
const ASK_WAIT: Duration = Duration::from_secs(3);
/// How long a start with no terminal waits for the panel to come.
const LOGIN_WAIT: Duration = Duration::from_secs(30);
/// How often the tooltip and the menu follow the files.
const REFRESH_INTERVAL: Duration = Duration::from_secs(3);

/// This process runs in a graphical session.
fn in_a_desktop() -> bool {
    ["DISPLAY", "WAYLAND_DISPLAY"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
}

/// The desktop has a tray: a StatusNotifierWatcher answers on the session
/// bus, and a host (the panel) is there to draw the items.
pub fn has_tray() -> bool {
    in_a_desktop()
        && on_own_runtime(async {
            let conn = Connection::session().await?;
            tray_host(&conn).await
        })
        .unwrap_or(false)
}

async fn tray_host(conn: &Connection) -> zbus::Result<bool> {
    let owned: bool = conn
        .call_method(Some(BUS), BUS_PATH, Some(BUS), "NameHasOwner", &(WATCHER,))
        .await?
        .body()
        .deserialize()?;
    if !owned {
        return Ok(false);
    }
    let host: OwnedVariant = conn
        .call_method(
            Some(WATCHER),
            WATCHER_PATH,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(WATCHER, "IsStatusNotifierHostRegistered"),
        )
        .await?
        .body()
        .deserialize()?;
    Ok(bool::try_from(host).unwrap_or(false))
}

/// Runs `work` on a runtime of its own, on a thread of its own: the caller
/// may be on a runtime already. `None`: it failed, or did not end in time.
fn on_own_runtime<T: Send + 'static>(
    work: impl Future<Output = zbus::Result<T>> + Send + 'static,
) -> Option<T> {
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .ok()?;
        match runtime.block_on(async { tokio::time::timeout(ASK_WAIT, work).await }) {
            Ok(Ok(value)) => Some(value),
            Ok(Err(error)) => {
                debug!(%error, "the session bus did not answer");
                None
            }
            Err(_) => {
                debug!("the session bus did not answer in time");
                None
            }
        }
    })
    .join()
    .ok()
    .flatten()
}

/// Runs `archestra tray --foreground`: the tray icon in this process, until
/// Quit.
pub fn run(home: &Path, args: TrayArgs) -> ExitCode {
    // Before anything is written: a desktop with no tray keeps no file. The
    // start at login of an older program may be what runs this: it goes.
    if !wait_for_tray() {
        if let Err(error) = super::leave_the_start_at_login(home) {
            warn!(%error, "the start at login of an older tray icon stays");
        }
        println!("{}", super::NO_TRAY);
        return ExitCode::SUCCESS;
    }
    let wait = if args.after_update {
        START_WAIT
    } else {
        Duration::ZERO
    };
    let lock = match super::prepare(home, wait, || super::leave_the_start_at_login(home)) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            info!("a tray icon runs already");
            super::tell_the_one_that_runs(home, args);
            return ExitCode::SUCCESS;
        }
        Err(error) => {
            warn!(%error, "the tray icon cannot take its lock");
            return ExitCode::FAILURE;
        }
    };
    super::list_among_the_apps(home);
    super::start_the_bridge(home);
    // The local app: its line opens it. One that does not start greys
    // its line; the tray icon goes on.
    crate::local::tray::start(home);
    let shown = show(home);
    crate::local::tray::forget();
    match shown {
        Ok(()) => {
            drop(lock);
            ExitCode::SUCCESS
        }
        Err(error) => {
            warn!(%error, "the tray icon cannot run");
            ExitCode::FAILURE
        }
    }
}

/// The desktop has a tray. A start that no terminal sees (such as the
/// start at login of an older program) may come before the panel: it waits
/// for the panel a while.
fn wait_for_tray() -> bool {
    if has_tray() {
        return true;
    }
    if !in_a_desktop() || io::stdout().is_terminal() {
        return false;
    }
    let until = Instant::now() + LOGIN_WAIT;
    while Instant::now() < until {
        std::thread::sleep(Duration::from_secs(1));
        if has_tray() {
            return true;
        }
    }
    false
}

/// What the main loop does next.
enum Event {
    /// A message of another run: a link, the setup, or Quit.
    Message(Message),
    /// A click on the item with this id.
    Click(i32),
    /// The state changed: the menu is built again.
    Changed,
    /// A new program is installed: the tray icon starts again from it.
    Restart,
    /// The periodic upload of the Claude Code sessions is due.
    PeriodicUpload,
    Quit,
}

/// What the main loop, the objects on the bus and the workers share.
struct Shared {
    home: PathBuf,
    /// The program that the runs start: this one.
    program: PathBuf,
    runs: Runs,
    /// The last check of the current Archestra.
    check: Mutex<Option<Check>>,
    /// What the apps said of their setups the last time they were asked.
    asked: Mutex<Vec<Asked>>,
    screen: Arc<Screen>,
    events: UnboundedSender<Event>,
    /// A [`Event::Changed`] is on its way.
    changing: Arc<AtomicBool>,
    menu: Mutex<MenuState>,
    tooltip: Mutex<String>,
    /// The connection that the badge of the icon shows.
    /// The state of the badge, and the faded frame of its pulse.
    health: Mutex<(Health, bool)>,
    /// The address of the current context, the last time the timer looked.
    base_url: Mutex<Option<String>>,
    /// Wakes the check, at a switch of the context.
    wake: Mutex<mpsc::Sender<()>>,
    /// The images of the icon, and the brand they are of
    /// ([`brand::follow`]).
    pixmaps: Mutex<(u64, Vec<Pixmap>)>,
    /// The menu of this desktop shows the logos of the apps
    /// ([`freedesktop::shows_logos`]).
    logos: bool,
    /// Counts the Claude Code sessions to upload, and starts the periodic
    /// upload.
    sessions: Arc<Watch>,
    /// What the tray icon connected on its own lately.
    auto: actions::AutoConnect,
}

impl Shared {
    fn product(&self) -> String {
        super::product(&self.home)
    }

    fn tooltip(&self) -> String {
        lock(&self.tooltip).clone()
    }

    fn menu(&self) -> MutexGuard<'_, MenuState> {
        lock(&self.menu)
    }

    /// The menu is built again soon.
    fn changed(&self) {
        changed(&self.changing, &self.events);
    }

    /// Asks the connected apps whether they are signed in, off the main
    /// loop: it may take seconds.
    fn ask_apps(&self) {
        let env = Environment::of_this_process(&self.home);
        let asked = snapshot::ask(&env, &SystemRunner);
        *lock(&self.asked) = asked;
    }

    /// Builds the menu from the state of the computer. `Some`: it changed,
    /// with its new revision.
    fn rebuild_menu(&self) -> Option<Update> {
        let env = Environment::of_this_process(&self.home);
        let check = lock(&self.check).clone();
        let asked = lock(&self.asked).clone();
        let state = snapshot::read(&Sources {
            env: &env,
            runner: &SystemRunner,
            bridge: &OsBridge,
            runs: &self.runs,
            check: check.as_ref(),
            asked: &asked,
            // The signs are pictures as the logos are.
            signs: self.logos,
        });
        let entries = model::menu(&state);
        let mut menu = self.menu();
        let tree = freedesktop::layout(&entries, &mut menu.ids);
        let tree = if self.logos {
            tree
        } else {
            freedesktop::without_logos(tree)
        };
        if tree == menu.tree {
            return None;
        }
        let changes = freedesktop::changes(&menu.tree, &tree);
        menu.tree = tree;
        menu.revision = menu.revision.wrapping_add(1);
        menu.named.clear();
        Some(Update {
            revision: menu.revision,
            changes,
        })
    }

    /// The pixmaps of the icon with the badge of the connection.
    fn icon(&self) -> Vec<Pixmap> {
        let (health, faded) = *lock(&self.health);
        lock(&self.pixmaps)
            .1
            .iter()
            .map(|image| Pixmap {
                size: image.size,
                argb: badge::badged_argb(&image.argb, image.size as usize, health, faded),
            })
            .collect()
    }

    /// Brings the tooltip and the badge up to date, and wakes the check
    /// when the current context changed (a switch in a terminal, or from
    /// the menu). What changed: the tooltip, the badge.
    fn refresh_face(&self) -> (bool, bool) {
        let check = lock(&self.check).clone();
        let host_run = self.runs.host();
        let Face {
            tooltip,
            health,
            faded,
        } = snapshot::face(
            &self.home,
            check.as_ref(),
            host_run
                .as_ref()
                .map(|(base_url, run)| (base_url.as_str(), *run)),
        );
        let base_url = current_base_url(&self.home);
        {
            let mut known = lock(&self.base_url);
            if *known != base_url {
                *known = base_url;
                let _ = lock(&self.wake).send(());
            }
        }
        let badge = std::mem::replace(&mut *lock(&self.health), (health, faded)) != (health, faded);
        // Another deployment, or another name or icon of this one: the
        // icon and the entries of the desktop app follow.
        let revision = brand::follow(&self.home);
        let rebranded = lock(&self.pixmaps).0 != revision;
        if rebranded {
            *lock(&self.pixmaps) = (revision, desktop::icon_pixmaps(&self.home));
            super::list_among_the_apps(&self.home);
        }
        let badge = badge || rebranded;
        let mut shown = lock(&self.tooltip);
        if *shown == tooltip {
            return (false, badge);
        }
        *shown = tooltip;
        (true, badge)
    }

    /// The action of the item with this id in the menu that the desktop
    /// drew last.
    fn action_of(&self, id: i32) -> Option<Action> {
        self.menu().tree.find(id)?.action.clone()
    }
}

fn changed(changing: &AtomicBool, events: &UnboundedSender<Event>) {
    if !changing.swap(true, Ordering::SeqCst) {
        let _ = events.send(Event::Changed);
    }
}

/// Puts the icon on the bus and runs until Quit.
fn show(home: &Path) -> io::Result<()> {
    let listener = Listener::bind(home)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("archestra-tray")
        .enable_all()
        .build()?;
    let done = runtime.block_on(async {
        let conn = Connection::session().await.map_err(io::Error::other)?;
        let desktop = std::env::var("XDG_CURRENT_DESKTOP").ok();
        let logos = freedesktop::shows_logos(desktop.as_deref());
        serve(home, listener, conn, logos).await
    });
    // The runs in work go on as processes of their own.
    runtime.shutdown_timeout(Duration::from_secs(1));
    done
}

/// The tray icon on the bus of `conn`, until Quit.
async fn serve(home: &Path, listener: Listener, conn: Connection, logos: bool) -> io::Result<()> {
    let (events, mut inbox) = tokio::sync::mpsc::unbounded_channel();
    let changing = Arc::new(AtomicBool::new(false));
    let on_change = {
        let (changing, events) = (Arc::clone(&changing), events.clone());
        Box::new(move || changed(&changing, &events))
    };
    let screen = Arc::new(Screen::of_tray(home, on_change));
    let sessions = {
        let events = events.clone();
        Watch::start(home, move || {
            let _ = events.send(Event::PeriodicUpload);
        })
    };
    let (wake, woken) = mpsc::channel();
    let mut ids = Ids::default();
    let tree = freedesktop::layout(&[], &mut ids);
    let shared = Arc::new(Shared {
        home: home.to_owned(),
        program: std::env::current_exe()?,
        runs: Runs::default(),
        check: Mutex::new(None),
        asked: Mutex::default(),
        screen,
        events: events.clone(),
        changing,
        menu: Mutex::new(MenuState {
            ids,
            tree,
            revision: 0,
            named: HashSet::new(),
        }),
        tooltip: Mutex::new(String::new()),
        health: Mutex::new((Health::NotConnected, false)),
        base_url: Mutex::new(current_base_url(home)),
        wake: Mutex::new(wake),
        pixmaps: Mutex::new((brand::follow(home), desktop::icon_pixmaps(home))),
        logos,
        sessions,
        auto: actions::AutoConnect::default(),
    });
    {
        let shared = Arc::clone(&shared);
        tokio::task::spawn_blocking(move || {
            shared.refresh_face();
            shared.rebuild_menu();
        })
        .await
        .map_err(io::Error::other)?;
    }
    let server = conn.object_server();
    server
        .at(
            ITEM_PATH,
            Item {
                shared: Arc::clone(&shared),
            },
        )
        .await
        .map_err(io::Error::other)?;
    server
        .at(
            MENU_PATH,
            Menu {
                shared: Arc::clone(&shared),
            },
        )
        .await
        .map_err(io::Error::other)?;
    let name = format!("org.kde.StatusNotifierItem-{}-1", std::process::id());
    conn.request_name(name.as_str())
        .await
        .map_err(io::Error::other)?;
    let mut watcher = owner_changes(&conn, WATCHER)
        .await
        .map_err(io::Error::other)?;
    register(&conn, &name).await;
    listen(listener, events.clone());
    check_now_and_then(Arc::clone(&shared), woken);
    // A click on Apply on a proposal's page: applied at once, then shown.
    let proposals = Arc::clone(&shared);
    super::nocturne_watch::start(home, move || {
        let _ = lock(&proposals.wake).send(());
    });
    info!("the tray icon runs");

    let mut timer = tokio::time::interval(REFRESH_INTERVAL);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // The beat of a pulse: the next frame of the badge and of the menu,
    // while a run that the menu shows is in work. Nothing pulses otherwise.
    let mut beat = tokio::time::interval(super::pulse::BEAT);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            event = inbox.recv() => {
                let Some(event) = event else { break };
                if !handle(&shared, &conn, event).await {
                    break;
                }
            }
            _ = timer.tick() => refresh(&shared, &conn).await,
            _ = beat.tick(), if shared.runs.busy() => refresh(&shared, &conn).await,
            owner = next(&mut watcher) => match owner {
                // The panel started again: the item goes to its new watcher.
                Some(Ok(message)) => {
                    let new_owner = message
                        .body()
                        .deserialize::<(String, String, String)>()
                        .map(|(_, _, new_owner)| new_owner)
                        .unwrap_or_default();
                    if !new_owner.is_empty() {
                        register(&conn, &name).await;
                    }
                }
                Some(Err(error)) => debug!(%error, "a message of the bus could not be read"),
                None => break,
            },
        }
    }
    let _ = conn.release_name(name.as_str()).await;
    info!("the tray icon ends");
    Ok(())
}

/// Does what an event asks. `false`: the tray icon ends.
async fn handle(shared: &Arc<Shared>, conn: &Connection, event: Event) -> bool {
    match event {
        Event::Message(Message::Link(link)) => work(shared, move |seams| {
            actions::follow_link(&link, seams);
            After::Nothing
        }),
        // Programs of other versions still ask the tray icon to show
        // itself: it runs, in the tray, and shows no notification.
        Event::Message(Message::SetUp | Message::Show) => {
            info!("asked to show itself: the tray icon runs");
        }
        Event::Message(Message::Quit) | Event::Quit => return false,
        Event::Click(id) => match shared.action_of(id) {
            Some(Action::Quit) => return false,
            Some(action) => {
                let keeps_open = action.keeps_menu_open();
                work(shared, move |seams| actions::perform(&action, seams));
                // A run that began shows in the menu.
                shared.changed();
                if keeps_open {
                    open_again(shared, conn, id).await;
                }
            }
            None => debug!(id, "a click on an item that is gone"),
        },
        // A run started, went on or ended: the menu, and the badge at once
        // rather than at the next tick (a disconnect is not connected from
        // its start).
        Event::Changed => {
            shared.changing.store(false, Ordering::SeqCst);
            // It builds the menu again too.
            refresh(shared, conn).await;
        }
        Event::Restart => return !restart(shared),
        Event::PeriodicUpload => work(shared, |seams| {
            actions::sessions::periodic(seams);
            After::Nothing
        }),
    }
    true
}

/// A switch turned ([`Action::keeps_menu_open`]): the desktop closed the
/// menu at the click, as every desktop does, and is asked to open the menu
/// that holds the switch again (`ItemActivationRequested`). A desktop that
/// does not take the request leaves it closed.
async fn open_again(shared: &Shared, conn: &Connection, id: i32) {
    let Some(parent) = shared.menu().tree.parent_of(id) else {
        return;
    };
    if let Ok(emitter) = SignalEmitter::new(conn, MENU_PATH)
        && let Err(error) = Menu::item_activation_requested(&emitter, parent, 0).await
    {
        debug!(%error, "the desktop was not asked to open the menu again");
    }
}

/// The tooltip and the menu as the files say them now.
async fn refresh(shared: &Arc<Shared>, conn: &Connection) {
    let worker = Arc::clone(shared);
    let Ok((tooltip, badge)) = tokio::task::spawn_blocking(move || worker.refresh_face()).await
    else {
        return;
    };
    if let Ok(emitter) = SignalEmitter::new(conn, ITEM_PATH) {
        if tooltip {
            let _ = Item::new_tool_tip(&emitter).await;
            let _ = Item::new_title(&emitter).await;
        }
        // The panel reads the pixmaps again: the badge is drawn in them.
        if badge {
            let _ = Item::new_icon(&emitter).await;
        }
    }
    update_menu(shared, conn).await;
}

/// Builds the menu again, and tells the desktop when it changed.
async fn update_menu(shared: &Arc<Shared>, conn: &Connection) {
    let worker = Arc::clone(shared);
    let Ok(Some(update)) = tokio::task::spawn_blocking(move || worker.rebuild_menu()).await else {
        return;
    };
    if let Ok(emitter) = SignalEmitter::new(conn, MENU_PATH) {
        menu::announce(&emitter, update).await;
    }
}

/// Puts the item in the tray of the watcher that runs.
async fn register(conn: &Connection, name: &str) {
    let registered = conn
        .call_method(
            Some(WATCHER),
            WATCHER_PATH,
            Some(WATCHER),
            "RegisterStatusNotifierItem",
            &(name,),
        )
        .await;
    match registered {
        Ok(_) => info!("the icon is in the tray"),
        Err(error) => warn!(%error, "the icon is not in the tray yet"),
    }
}

/// The changes of the owner of the bus name `name`.
async fn owner_changes(conn: &Connection, name: &str) -> zbus::Result<MessageStream> {
    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .sender(BUS)
        .interface(BUS)
        .member("NameOwnerChanged")
        .arg(0, name)
        .build()?;
    MessageStream::for_match_rule(rule, conn, None).await
}

fn next(
    stream: &mut MessageStream,
) -> impl Future<Output = Option<zbus::Result<zbus::Message>>> + '_ {
    std::future::poll_fn(move |cx| Pin::new(&mut *stream).poll_next(cx))
}

/// Takes the messages of other runs on a thread of its own, and hands each
/// to the main loop.
fn listen(mut listener: Listener, events: UnboundedSender<Event>) {
    std::thread::spawn(move || {
        loop {
            match listener.next() {
                Ok(message) => {
                    if events.send(Event::Message(message)).is_err() {
                        return;
                    }
                }
                Err(error) => {
                    warn!(%error, "the tray icon takes no more links");
                    return;
                }
            }
        }
    });
}

/// Asks the current Archestra for its manifest at the start, after a
/// switch of the context, and then about every minute, or sooner after no
/// answer, each wait with its jitter ([`snapshot::check_wait`]), and
/// starts again from a program that an update installed meanwhile
/// ([`super::instance::restart_for_installed`]), or installs the update
/// that the check found ([`actions::update_due`]). The badge
/// of the icon follows the network.
/// The connected apps are asked whether they are signed in at the start,
/// after a switch, and every ten minutes: that runs their commands.
fn check_now_and_then(shared: Arc<Shared>, woken: Receiver<()>) {
    std::thread::spawn(move || {
        let mut asked_apps: Option<Instant> = None;
        loop {
            let check = current_base_url(&shared.home)
                .map(|base_url| snapshot::check(&shared.home, &base_url));
            let wait = snapshot::check_wait(check.as_ref(), fastrand::f64());
            shared.runs.note_check(check.as_ref());
            // A computer connected and signed in before a connect linked
            // the MCP bridge: it links itself with the sign-in. First, so
            // that an app that waits for its connect does not hold it back;
            // it waits between its tries, and the connect comes then.
            if let Some(due) = super::auto_link_due(
                &shared.home,
                check.as_ref(),
                shared.runs.quiet(),
                &shared.auto,
            ) {
                let worker = Arc::clone(&shared);
                work(&shared, move |seams| {
                    actions::auto_link_bridge(
                        &due,
                        &worker.auto,
                        seams,
                        &crate::contexts::OsBridge,
                    );
                    After::Nothing
                });
            } else if let Some(due) =
                super::auto_connect_due(&shared.home, check.as_ref(), shared.runs.quiet())
            {
                // A new app on this computer, signed in: it connects on its
                // own.
                let worker = Arc::clone(&shared);
                work(&shared, move |seams| {
                    actions::auto_connect(&due, &worker.auto, seams);
                    After::Nothing
                });
            }
            let running = super::instance::at_start(&shared.home);
            // What an earlier version left of an old setup, and that keeps
            // an app from starting, goes.
            super::sweep_leftovers(&shared.home, shared.runs.quiet());
            // An update installed another program while the tray icon ran:
            // it starts again from it once the tray icon is ready (no run,
            // dialog or open menu holds it).
            let ready = shared.runs.quiet();
            let restarting = super::instance::restart_for_installed(&shared.home, running, ready);
            // Else the program that the check found is installed now, by
            // itself: the menu has no line that updates.
            let update = !restarting
                && actions::update_due(&shared.home, check.as_ref(), running, &shared.runs);
            shared.runs.note_pending(
                !ready && actions::update_pending(&shared.home, check.as_ref(), running),
            );
            *lock(&shared.check) = check;
            if restarting {
                let _ = shared.events.send(Event::Restart);
            } else if update {
                work(&shared, actions::update_by_itself);
            }
            if asked_apps.is_none_or(|at| at.elapsed() >= snapshot::ASK_APPS_INTERVAL) {
                shared.ask_apps();
                asked_apps = Some(Instant::now());
            }
            shared.changed();
            match woken.recv_timeout(wait) {
                Ok(()) => {
                    while woken.try_recv().is_ok() {}
                    asked_apps = None;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    });
}

fn current_base_url(home: &Path) -> Option<String> {
    let contexts = contexts::load(home).ready().ok()?;
    Some(contexts.current()?.base_url.clone())
}

/// Runs `job` on a worker thread, with the seams of this computer.
fn work(shared: &Arc<Shared>, job: impl FnOnce(&Seams<'_>) -> After + Send + 'static) {
    let shared = Arc::clone(shared);
    // Counted before the thread starts: the check that dispatched it sees
    // it at once, and no restart or update comes in between.
    shared.runs.reserve();
    std::thread::spawn(move || {
        // The restart after an update waits for it ([`Runs::quiet`]).
        let _working = shared.runs.adopt();
        let env = Environment::of_this_process(&shared.home);
        let program = ChildProgram::new(shared.program.clone());
        let seams = Seams {
            env: &env,
            runner: &SystemRunner,
            program: &program,
            desktop: &*shared.screen,
            runs: &shared.runs,
        };
        let after = job(&seams);
        // The run ended: the menu shows its end now, not at the next tick,
        // and again once the apps said how their setups are.
        shared.changed();
        // A run may have changed a setup: the menu shows it as it is now,
        // and the sessions as an upload left them.
        shared.ask_apps();
        shared.changed();
        shared.sessions.wake();
        match after {
            After::Nothing => {}
            After::Quit => {
                let _ = shared.events.send(Event::Quit);
            }
            After::Restart => {
                let _ = shared.events.send(Event::Restart);
            }
            After::AskAgain => {
                let _ = lock(&shared.wake).send(());
            }
        }
    });
}

/// Starts the tray icon again from the program in `~/.archestra/bin`.
/// `true`: it started, and this one ends; the new one waits for its lock.
fn restart(shared: &Arc<Shared>) -> bool {
    let arguments = ["tray", "--foreground", "--after-update"].map(std::ffi::OsString::from);
    match crate::bridge::autostart::spawn_detached(
        &super::program_to_start(&shared.home),
        &arguments,
    ) {
        Ok(_) => true,
        Err(error) => {
            warn!(%error, "the tray icon did not start again: it goes on with the program it runs");
            false
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests;
