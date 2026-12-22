//! The tray icon on macOS: an item in the menu bar (`NSStatusItem`) of an
//! app with no Dock icon, whose menu is [`model::menu`], built again each
//! time it opens. AppKit needs the main thread, so [`run`] takes it over
//! and runs the event loop there. The state of the menu bar item is a
//! thread-local of that thread. Each click runs on a thread of its own (a
//! worker), so the menu never waits: a worker asks its questions in alerts
//! that the main thread shows for it ([`dispatch2::run_on_main`]), and
//! waits for the answer. The alerts and the menu are AppKit's own, in the
//! person's appearance, light or dark. A run shows on the line of its app,
//! with its steps under it, among them the step that waits for the person.
//!
//! The tray icon is the app `~/Applications/Archestra.app`
//! ([`super::launcher`]): macOS gives it the `archestra://` links as Apple
//! events (`GURL`), which [`Controller`] takes. An app that LaunchServices
//! started for a link waits a moment for its link ([`launched`]): the
//! program then follows it as `archestra link` does.
//!
//! Two more threads, as on Windows: one takes the messages of other runs
//! ([`super::handover`]), one asks the current Archestra for its manifest
//! ([`snapshot::check`]) and the connected apps for their sign-in
//! ([`snapshot::ask`]).
//!
//! The tray icon shows no notifications or banners: a notice goes to the
//! log ([`actions::log_notice`]), and the menu shows the state of each
//! run, with the step that waits for the person.

mod hosts_window;
mod switch_line;

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use dispatch2::{DispatchQueue, run_on_main};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, ProtocolObject};
use objc2::{AllocAnyThread, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSAppearanceCustomization,
    NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSApplication, NSApplicationActivationPolicy,
    NSBitmapFormat, NSBitmapImageRep, NSColor, NSDeviceRGBColorSpace, NSEventMask, NSFont, NSImage,
    NSMenu, NSMenuDelegate, NSMenuItem, NSModalResponseOK, NSOpenPanel, NSStatusBar, NSStatusItem,
    NSTextField, NSVariableStatusItemLength,
};
use objc2_foundation::{
    NSArray, NSDate, NSDefaultRunLoopMode, NSObjectProtocol, NSRunLoop, NSRunLoopCommonModes,
    NSSize, NSString, NSTimer, NSURL,
};
use tracing::{debug, info, warn};

use super::actions::{self, After, Desktop, FileQuestion, Notice, Runs, Seams, TextQuestion};
use super::child::ChildProgram;
use super::handover::{self, Listener, Message};
use super::model::{self, Action, Entry, Icon, Mark};
use super::sessions_watch::Watch;
use super::snapshot::{self, Asked, Check, Face, Sources};
use super::status::Tracked;
use super::{Launched, START_WAIT, TrayArgs, app_icons, launcher, menu_bar, model::PRODUCT};
use crate::connect::SystemRunner;
use crate::connect::paths::Environment;
use crate::contexts::{self, OsBridge};

/// How often the picture and the tooltip of the item are brought up to
/// date, and a switch of the context in a terminal is seen.
const REFRESH_INTERVAL: Duration = Duration::from_secs(3);
/// How long an app that LaunchServices started waits for the Apple event
/// that says why: a link, or a plain open.
const LAUNCH_WAIT: Duration = Duration::from_secs(2);
/// The size of a picture before a line of the menu or a row of a status
/// window, in points.
const LINE_PICTURE: f64 = 16.0;
/// The least room between the label of a line of the menu and its detail,
/// in points.
const DETAIL_GAP: f64 = 8.0;

/// The four-character codes of the Apple events of an app.
const fn code(text: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*text)
}
const INTERNET_EVENT_CLASS: u32 = code(b"GURL");
const GET_URL: u32 = code(b"GURL");
const CORE_EVENT_CLASS: u32 = code(b"aevt");
const OPEN_APPLICATION: u32 = code(b"oapp");
const REOPEN_APPLICATION: u32 = code(b"rapp");
const DIRECT_OBJECT: u32 = code(b"----");

/// The links that came as Apple events and that nothing took yet.
static LINKS: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// The event of a plain open came: no link comes with this start.
static OPENED: AtomicBool = AtomicBool::new(false);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the main thread and the workers share.
pub(super) struct Shared {
    home: PathBuf,
    /// The program that the runs start: the installed one, not the copy
    /// in `Archestra.app` that runs the icon. The copy is signed again for
    /// this computer, so to the macOS Keychain it is another app: a run of
    /// it that reads the sign-in would make macOS ask the person, and a
    /// sign-in it stored would make macOS ask each time an app's token
    /// helper (the installed program) reads it.
    program: PathBuf,
    runs: Runs,
    /// The last check of the current Archestra.
    check: Mutex<Option<Check>>,
    /// What the apps said of their setups the last time they were asked.
    asked: Mutex<Vec<Asked>>,
    /// Wakes the check of the current Archestra.
    wake: Mutex<Sender<()>>,
    /// Counts the Claude Code sessions to upload, and starts the periodic
    /// upload.
    sessions: Arc<Watch>,
    /// What the tray icon connected on its own lately.
    auto: actions::AutoConnect,
}

impl Shared {
    /// The current Archestra is asked again now.
    fn ask_again(&self) {
        let _ = lock(&self.wake).send(());
    }

    /// Asks the connected apps whether they are signed in, off the main
    /// thread: it may take seconds.
    fn ask_apps(&self) {
        let env = Environment::of_this_process(&self.home);
        let asked = snapshot::ask(&env, &SystemRunner);
        *lock(&self.asked) = asked;
    }
}

/// The state of the main thread.
struct Tray {
    shared: Arc<Shared>,
    item: Retained<NSStatusItem>,
    /// The actions of the lines of the menu that is open, by their tags
    /// (the place in the list, plus 1).
    actions: Vec<Action>,
    /// The address of the current context, the last time the timer looked.
    base_url: Option<String>,
    /// What the item shows: the face, and the menu bar it is for (dark or
    /// not).
    shown: Option<(Face, bool)>,
    /// The menu is open: it follows the state while the person looks at it.
    open: bool,
    /// The lines that the menu shows.
    entries: Vec<Entry>,
}

thread_local! {
    static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
    static CONTROLLER: RefCell<Option<Retained<Controller>>> = const { RefCell::new(None) };
    /// The edges of the lines of the menu that was measured last
    /// ([`edges`]).
    static EDGES: RefCell<Option<Measured>> = const { RefCell::new(None) };
}

/// The edges of the lines of a menu that must not make it wider, and what
/// they were measured for: the lines of the menu without what is cut, in a
/// font of the menu of this size.
struct Measured {
    lines: Vec<Entry>,
    font: f64,
    edges: Vec<Option<f64>>,
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: AppKit calls it on the main thread only: the
    //   menu, the timer and the Apple events.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayController"]
    struct Controller;

    impl Controller {
        /// The timer of the item.
        #[unsafe(method(refresh:))]
        fn refresh_timer(&self, _timer: &NSTimer) {
            refresh(self.mtm());
        }

        /// The beat of the pulse of a connection in work.
        #[unsafe(method(pulse:))]
        fn pulse_timer(&self, _timer: &NSTimer) {
            pulse(self.mtm());
        }

        /// A click on a line of the menu.
        #[unsafe(method(picked:))]
        fn picked(&self, sender: &NSMenuItem) {
            picked(sender.tag());
        }

        /// `GURL`: a link that LaunchServices gives this app.
        #[unsafe(method(handleURLEvent:withReplyEvent:))]
        fn handle_url_event(&self, event: &AnyObject, _reply: &AnyObject) {
            // SAFETY: `paramDescriptorForKeyword:` of an
            // `NSAppleEventDescriptor` takes an `AEKeyword` (a 32-bit
            // code) and gives a descriptor or nil; `stringValue` gives an
            // `NSString` or nil.
            let link: Option<Retained<NSString>> = unsafe {
                let direct: Option<Retained<AnyObject>> =
                    msg_send![event, paramDescriptorForKeyword: DIRECT_OBJECT];
                match direct {
                    Some(direct) => msg_send![&*direct, stringValue],
                    None => None,
                }
            };
            if let Some(link) = link {
                info!("the app got a link");
                lock(&LINKS).push(link.to_string());
                take_links();
            }
        }

        /// `oapp`: the app was opened with nothing to open.
        #[unsafe(method(handleOpenEvent:withReplyEvent:))]
        fn handle_open_event(&self, _event: &AnyObject, _reply: &AnyObject) {
            OPENED.store(true, Ordering::SeqCst);
        }

        /// `rapp`: the person opened the app again while it runs, from the
        /// Finder or Launchpad. The icon is in the menu bar already.
        #[unsafe(method(handleReopenEvent:withReplyEvent:))]
        fn handle_reopen_event(&self, _event: &AnyObject, _reply: &AnyObject) {
            OPENED.store(true, Ordering::SeqCst);
            info!("the app was opened again: the tray icon runs already");
        }
    }

    unsafe impl NSObjectProtocol for Controller {}

    unsafe impl NSMenuDelegate for Controller {
        /// The menu is about to open: it is built again from the state.
        #[unsafe(method(menuNeedsUpdate:))]
        fn menu_needs_update(&self, menu: &NSMenu) {
            build(self.mtm(), menu, true);
        }

        /// The menu opened: until it closes, a change of the state shows
        /// in it at once.
        #[unsafe(method(menuWillOpen:))]
        fn menu_will_open(&self, _menu: &NSMenu) {
            set_open(true);
        }

        #[unsafe(method(menuDidClose:))]
        fn menu_did_close(&self, _menu: &NSMenu) {
            set_open(false);
        }
    }
);

impl Controller {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(());
        // SAFETY: `init` of `NSObject` takes no arguments.
        unsafe { msg_send![super(this), init] }
    }
}

/// The controller of this app, made once, with its Apple events.
fn controller(mtm: MainThreadMarker) -> Retained<Controller> {
    CONTROLLER.with_borrow_mut(|controller| {
        if let Some(controller) = controller {
            return Retained::clone(controller);
        }
        let made = Controller::new(mtm);
        let manager = objc2_foundation::NSAppleEventManager::sharedAppleEventManager();
        for (class, id, selector) in [
            (
                INTERNET_EVENT_CLASS,
                GET_URL,
                sel!(handleURLEvent:withReplyEvent:),
            ),
            (
                CORE_EVENT_CLASS,
                OPEN_APPLICATION,
                sel!(handleOpenEvent:withReplyEvent:),
            ),
            (
                CORE_EVENT_CLASS,
                REOPEN_APPLICATION,
                sel!(handleReopenEvent:withReplyEvent:),
            ),
        ] {
            // SAFETY: the handler has the method of `selector`, with two
            // descriptors as its arguments; the event class and id are
            // 32-bit codes. The manager does not keep the handler alive:
            // the thread-local keeps it for the life of the process.
            unsafe {
                let _: () = msg_send![
                    &*manager,
                    setEventHandler: &*made,
                    andSelector: selector,
                    forEventClass: class,
                    andEventID: id
                ];
            }
        }
        *controller = Some(Retained::clone(&made));
        made
    })
}

/// The app with no Dock icon and no main menu, on the main thread.
fn application(mtm: MainThreadMarker) -> Retained<NSApplication> {
    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app
}

/// How the app that runs was opened. It runs the events of the app until
/// the Apple event of the start comes, a link or a plain open, and at most
/// [`LAUNCH_WAIT`].
pub(super) fn launched() -> Launched {
    let Some(mtm) = MainThreadMarker::new() else {
        return Launched::Downloaded;
    };
    let app = application(mtm);
    controller(mtm);
    app.finishLaunching();
    let until = Instant::now() + LAUNCH_WAIT;
    while Instant::now() < until && lock(&LINKS).is_empty() && !OPENED.load(Ordering::SeqCst) {
        let soon = NSDate::dateWithTimeIntervalSinceNow(0.05);
        // SAFETY: the default mode is a valid run loop mode.
        let event = unsafe {
            app.nextEventMatchingMask_untilDate_inMode_dequeue(
                NSEventMask::Any,
                Some(&soon),
                NSDefaultRunLoopMode,
                true,
            )
        };
        if let Some(event) = event {
            app.sendEvent(&event);
        }
    }
    let mut links = std::mem::take(&mut *lock(&LINKS));
    if !links.is_empty() {
        if links.len() > 1 {
            debug!(
                count = links.len(),
                "more links came at the start: the first is followed"
            );
        }
        return Launched::Link(links.swap_remove(0));
    }
    let installed = std::env::current_exe().ok().is_some_and(|program| {
        let home = std::env::home_dir();
        let app = launcher::app_of_program(&program);
        match (home, app) {
            (Some(home), Some(app)) => {
                crate::connect::install::same_file(app, &launcher::app_path(&home))
            }
            _ => false,
        }
    });
    if installed {
        Launched::Installed
    } else {
        Launched::Downloaded
    }
}

/// Runs `archestra tray --foreground`: the item in the menu bar in this
/// process, until Quit.
pub fn run(home: &Path, args: TrayArgs) -> ExitCode {
    let Some(mtm) = MainThreadMarker::new() else {
        warn!("the tray icon must run on the main thread");
        return ExitCode::FAILURE;
    };
    let app = application(mtm);
    controller(mtm);
    let wait = if args.after_update {
        START_WAIT
    } else {
        Duration::ZERO
    };
    let lock = match super::prepare(home, wait, || super::leave_the_start_at_login(home)) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            info!("a tray icon runs already");
            // Links that LaunchServices gave this app go to that one.
            let links = std::mem::take(&mut *self::lock(&LINKS));
            for link in &links {
                if let Err(error) = handover::send(home, &Message::Link(link.clone())) {
                    warn!(%error, "the tray icon that runs did not take the link");
                }
            }
            if links.is_empty() {
                super::tell_the_one_that_runs(home, args);
            }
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
    match show(mtm, &app, home) {
        Ok(()) => {
            app.run();
            drop(lock);
            ExitCode::SUCCESS
        }
        Err(error) => {
            warn!(%error, "the tray icon cannot run");
            ExitCode::FAILURE
        }
    }
}

/// Puts the item in the menu bar and starts the threads and the timer. The
/// event loop of the app runs after it.
fn show(mtm: MainThreadMarker, _app: &NSApplication, home: &Path) -> std::io::Result<()> {
    let listener = Listener::bind(home)?;
    let controller = controller(mtm);
    let item = NSStatusBar::systemStatusBar().statusItemWithLength(NSVariableStatusItemLength);
    let menu = NSMenu::new(mtm);
    // An item with no action stays as it is set: the menu does not ask a
    // validator.
    menu.setAutoenablesItems(false);
    menu.setDelegate(Some(ProtocolObject::from_ref(&*controller)));
    item.setMenu(Some(&menu));
    let (wake, woken) = mpsc::channel();
    let shared = Arc::new(Shared {
        home: home.to_owned(),
        program: super::program_to_start(home),
        runs: Runs::default(),
        check: Mutex::new(None),
        asked: Mutex::default(),
        wake: Mutex::new(wake),
        sessions: Watch::start(home, || DispatchQueue::main().exec_async(periodic_upload)),
        auto: actions::AutoConnect::default(),
    });
    TRAY.with_borrow_mut(|tray| {
        *tray = Some(Tray {
            shared: Arc::clone(&shared),
            item,
            actions: Vec::new(),
            base_url: current_base_url(home),
            shown: None,
            open: false,
            entries: Vec::new(),
        });
    });
    refresh(mtm);
    listen(listener);
    #[cfg(feature = "dev-commands")]
    {
        let traced = Arc::clone(&shared);
        super::trace::start(move || entries_now(&traced));
    }
    check_now_and_then(Arc::clone(&shared), woken);
    // A click on Apply on a proposal's page: applied at once, then shown.
    let proposals = Arc::clone(&shared);
    super::nocturne_watch::start(home, move || proposals.ask_again());
    // SAFETY: the controller has the method `refresh:` with one `NSTimer`
    // argument, and the timer keeps a strong reference to its target. The
    // run loop keeps the timer. In the common modes: it fires while the
    // menu is open too, which tracks the mouse in a mode of its own.
    unsafe {
        let timer = NSTimer::timerWithTimeInterval_target_selector_userInfo_repeats(
            REFRESH_INTERVAL.as_secs_f64(),
            &controller,
            sel!(refresh:),
            None,
            true,
        );
        NSRunLoop::mainRunLoop().addTimer_forMode(&timer, NSRunLoopCommonModes);
        // The beat of a pulse, as often as its frames change.
        let beat = NSTimer::timerWithTimeInterval_target_selector_userInfo_repeats(
            super::pulse::BEAT.as_secs_f64(),
            &controller,
            sel!(pulse:),
            None,
            true,
        );
        NSRunLoop::mainRunLoop().addTimer_forMode(&beat, NSRunLoopCommonModes);
    }
    // A link that came with the start.
    take_links();
    // One Archestra among the apps: a downloaded copy that the person
    // dragged to Applications has done its work.
    launcher::trash_installed_download(home);
    info!("the tray icon runs");
    Ok(())
}

fn with_shared<T>(work: impl FnOnce(&Arc<Shared>) -> T) -> Option<T> {
    let shared = TRAY.with_borrow(|tray| tray.as_ref().map(|tray| Arc::clone(&tray.shared)))?;
    Some(work(&shared))
}

fn current_base_url(home: &Path) -> Option<String> {
    let contexts = contexts::load(home).ready().ok()?;
    Some(contexts.current()?.base_url.clone())
}

/// The links that came as Apple events, each followed on a worker. None
/// while the item is not there yet: [`show`] takes them then.
fn take_links() {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let links = std::mem::take(&mut *lock(&LINKS));
    for link in links {
        work(&shared, move |seams| {
            actions::follow_link(&link, seams);
            After::Nothing
        });
    }
}

/// Takes the messages of other runs on a thread of its own, and hands each
/// to the main thread.
fn listen(mut listener: Listener) {
    std::thread::spawn(move || {
        loop {
            match listener.next() {
                Ok(message) => DispatchQueue::main().exec_async(move || take_message(message)),
                Err(error) => {
                    warn!(%error, "the tray icon takes no more links");
                    return;
                }
            }
        }
    });
}

/// A message of another run, on the main thread.
fn take_message(message: Message) {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    match message {
        Message::Link(link) => work(&shared, move |seams| {
            actions::follow_link(&link, seams);
            After::Nothing
        }),
        // Programs of other versions still ask the tray icon to show
        // itself: it runs, in the menu bar, and shows no notification.
        Message::SetUp | Message::Show => info!("asked to show itself: the tray icon runs"),
        Message::Quit => quit(),
    }
}

/// Asks the current Archestra for its manifest at the start, after a
/// switch of the context, and then about every minute, or sooner after no
/// answer, each wait with its jitter ([`snapshot::check_wait`]): what the
/// agent found, else its own ask ([`super::look`]), and
/// after each check keeps `archestra` in the background, the updater,
/// running and starts again from a program that an update installed
/// meanwhile ([`super::follow_updates`]). The badge
/// of the item follows the network. The connected apps are asked whether
/// they are signed in at the start, after a switch, and every ten minutes:
/// that runs their commands.
fn check_now_and_then(shared: Arc<Shared>, woken: Receiver<()>) {
    std::thread::spawn(move || {
        let mut asked_apps: Option<Instant> = None;
        // The check after a wake asks Archestra itself.
        let mut woke = false;
        loop {
            let base_url = current_base_url(&shared.home);
            let looked = super::look(&shared.home, base_url.as_deref(), woke);
            let check = looked.check.clone();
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
            // What an earlier version left of an old setup, and that keeps
            // an app from starting, goes.
            super::sweep_leftovers(&shared.home, shared.runs.quiet());
            let restarting = super::follow_updates(&shared.home, shared.runs.quiet());
            *lock(&shared.check) = check;
            if restarting {
                DispatchQueue::main().exec_async(restart);
            }
            if asked_apps.is_none_or(|at| at.elapsed() >= snapshot::ASK_APPS_INTERVAL) {
                shared.ask_apps();
                asked_apps = Some(Instant::now());
            }
            // Until the next check the menu follows what the agent finds.
            match super::wait_for_the_next_check(&shared.home, &woken, &looked, base_url.as_deref())
            {
                super::Waited::Woken => {
                    asked_apps = None;
                    woke = true;
                }
                // An app that came or went changes nothing of what the
                // agent found: the next check reads the agent as before.
                super::Waited::Due | super::Waited::AppsChanged => woke = false,
                super::Waited::Ended => return,
            }
        }
    });
}

/// The next frame of a pulse, while a run that the menu shows is in work:
/// the badge of the item and the signs of the open menu fade and come back.
/// Nothing pulses otherwise, and the beat does nothing.
fn pulse(mtm: MainThreadMarker) {
    if with_shared(|shared| shared.runs.busy()) == Some(true) {
        refresh(mtm);
    }
}

/// Brings the picture and the tooltip of the item up to date, and wakes
/// the check when the current context changed (a switch in a terminal, or
/// from the menu). The picture is made again for another face, or a menu
/// bar that went dark or light.
fn refresh(mtm: MainThreadMarker) {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    // The hosts window, while it is open, follows the hosts, and the menu
    // that is open follows the state.
    hosts_window::refresh(mtm);
    menu_changed();
    let check = lock(&shared.check).clone();
    let host_run = shared.runs.host();
    let face = snapshot::face(
        &shared.home,
        check.as_ref(),
        host_run
            .as_ref()
            .map(|(base_url, run)| (base_url.as_str(), *run)),
    );
    let base_url = current_base_url(&shared.home);
    TRAY.with_borrow_mut(|tray| {
        let Some(tray) = tray else {
            return;
        };
        if tray.base_url != base_url {
            tray.base_url = base_url;
            shared.ask_again();
        }
        let Some(button) = tray.item.button(mtm) else {
            return;
        };
        let dark = is_dark(&button.effectiveAppearance());
        let wanted = (face, dark);
        if tray.shown.as_ref() == Some(&wanted) {
            return;
        }
        let (face, _) = &wanted;
        let images: Vec<(usize, Vec<u8>)> = menu_bar::images(face.health, dark, face.faded)
            .into_iter()
            .map(|image| (image.size, image.rgba))
            .collect();
        if let Some(image) = image_of(&images, menu_bar::POINTS) {
            button.setImage(Some(&image));
        }
        button.setToolTip(Some(&NSString::from_str(&face.tooltip)));
        tray.shown = Some(wanted);
    });
}

/// Draws the item again on the main thread now, not at the next tick of
/// its timer: a run started or ended.
fn refresh_now() {
    DispatchQueue::main().exec_async(|| {
        if let Some(mtm) = MainThreadMarker::new() {
            refresh(mtm);
        }
    });
}

/// The appearance is a dark one.
fn is_dark(appearance: &objc2_app_kit::NSAppearance) -> bool {
    // SAFETY: the names are the constants of AppKit.
    let names = unsafe { NSArray::from_slice(&[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]) };
    appearance
        .bestMatchFromAppearancesWithNames(&names)
        // SAFETY: the name is the constant of AppKit.
        .is_some_and(|name| &*name == unsafe { NSAppearanceNameDarkAqua })
}

/// An image of `points` × `points` points from images of `size` × `size`
/// pixels (RGBA, the colour not multiplied by the alpha, the top row
/// first): one for each scale of the screen. `None`: no image could be
/// made.
fn image_of(images: &[(usize, Vec<u8>)], points: f64) -> Option<Retained<NSImage>> {
    let image = NSImage::initWithSize(NSImage::alloc(), NSSize::new(points, points));
    let mut any = false;
    for (size, rgba) in images {
        let Ok(side) = isize::try_from(*size) else {
            continue;
        };
        if rgba.len() != size * size * 4 {
            continue;
        }
        // SAFETY: null planes: the image keeps a buffer of its own, of
        // `side` rows of `side * 4` bytes, which the copy below fills.
        let rep = unsafe {
            NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bitmapFormat_bytesPerRow_bitsPerPixel(
                NSBitmapImageRep::alloc(),
                std::ptr::null_mut(),
                side,
                side,
                8,
                4,
                true,
                false,
                NSDeviceRGBColorSpace,
                NSBitmapFormat::AlphaNonpremultiplied,
                side * 4,
                32,
            )
        };
        let Some(rep) = rep else {
            continue;
        };
        let data = rep.bitmapData();
        if data.is_null() {
            continue;
        }
        // SAFETY: the buffer of the image has `size * size * 4` bytes, as
        // its rows and their length say.
        unsafe { std::ptr::copy_nonoverlapping(rgba.as_ptr(), data, rgba.len()) };
        rep.setSize(NSSize::new(points, points));
        image.addRepresentation(&rep);
        any = true;
    }
    any.then_some(image)
}

/// The picture of a line of the menu: the logo of an app, the sign of a
/// state, or both, at 1x and 2x.
fn line_picture(icon: Icon) -> Option<Retained<NSImage>> {
    let images: Vec<(usize, Vec<u8>)> = [1u32, 2]
        .into_iter()
        .filter_map(|scale| {
            let size = LINE_PICTURE as u32 * scale;
            let logo = app_icons::picture(icon, size)?;
            Some((logo.size as usize, logo.rgba))
        })
        .collect();
    let image = image_of(&images, LINE_PICTURE)?;
    // A pictogram takes the colour of the text, as a symbol of the system.
    if icon.glyph.is_some() {
        image.setTemplate(true);
    }
    Some(image)
}

/// Builds the menu from the state of the computer, as it opens, and while
/// it is open. Not `always`: only when its lines changed.
fn build(mtm: MainThreadMarker, menu: &NSMenu, always: bool) {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let entries = entries_now(&shared);
    let same = TRAY.with_borrow(|tray| tray.as_ref().is_some_and(|tray| tray.entries == entries));
    if same && !always {
        return;
    }
    let controller = controller(mtm);
    let mut actions = Vec::new();
    sync_entries(mtm, menu, &entries, &mut actions, &controller);
    TRAY.with_borrow_mut(|tray| {
        if let Some(tray) = tray {
            tray.actions = actions;
            tray.entries = entries;
        }
    });
}

/// The lines of the menu, from the state of the computer now.
fn entries_now(shared: &Shared) -> Vec<Entry> {
    // AppKit waits for the menu: no wait for the user's shell here.
    let env = Environment::of_this_process_now(&shared.home);
    let check = lock(&shared.check).clone();
    let asked = lock(&shared.asked).clone();
    let state = snapshot::read(&Sources {
        env: &env,
        runner: &SystemRunner,
        bridge: &OsBridge,
        runs: &shared.runs,
        check: check.as_ref(),
        asked: &asked,
        // A line of a menu of macOS has an image before its title.
        signs: true,
    });
    model::menu(&state)
}

/// Notes whether the menu is open. An open menu holds the start again
/// after an update ([`actions::Runs::quiet`]).
fn set_open(open: bool) {
    TRAY.with_borrow_mut(|tray| {
        if let Some(tray) = tray {
            tray.open = open;
            tray.shared.runs.menu_opened(open);
        }
    });
}

/// The state may have changed: the menu that is open shows it now. A
/// closed menu is built when it opens. On the main thread; a worker hands
/// it over with [`menu_changed_soon`].
fn menu_changed() {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let menu = TRAY.with_borrow(|tray| {
        let tray = tray.as_ref().filter(|tray| tray.open)?;
        tray.item.menu(mtm)
    });
    if let Some(menu) = menu {
        build(mtm, &menu, false);
    }
}

/// [`menu_changed`] from any thread: the main queue runs it while the menu
/// is open too.
fn menu_changed_soon() {
    DispatchQueue::main().exec_async(menu_changed);
}

/// Makes the lines of `menu` those of `entries`, its submenus included. A
/// line of the same kind in the same place is changed where it is, so a
/// submenu that is open stays open while its lines change. The tag of a
/// line with an action is its place in `actions`, plus 1.
fn sync_entries(
    mtm: MainThreadMarker,
    menu: &NSMenu,
    entries: &[Entry],
    actions: &mut Vec<Action>,
    controller: &Controller,
) {
    let edges = edges(mtm, entries, controller);
    for (index, entry) in entries.iter().enumerate() {
        let at = index as isize;
        let edge = edges.get(index).copied().flatten();
        let fresh = line_of(mtm, entry, edge, actions, controller);
        let existing = (at < menu.numberOfItems())
            .then(|| menu.itemAtIndex(at))
            .flatten();
        let line = match existing {
            // A line that gets a picture, or loses its picture, is made
            // again: an open menu keeps the place of the picture of a line
            // that lost it, and draws its title after that place.
            Some(existing)
                if same_kind(&existing, entry)
                    && existing.image().is_some() == fresh.image().is_some() =>
            {
                copy_line(&fresh, &existing);
                // A line with a view of its own draws the item again.
                if let Some(view) = existing.view() {
                    view.setNeedsDisplay(true);
                }
                existing
            }
            Some(_) => {
                menu.removeItemAtIndex(at);
                menu.insertItem_atIndex(&fresh, at);
                fresh
            }
            None => {
                menu.addItem(&fresh);
                fresh
            }
        };
        if let Entry::Submenu { entries, .. } = entry {
            let submenu = line.submenu().unwrap_or_else(|| {
                let submenu = NSMenu::new(mtm);
                submenu.setAutoenablesItems(false);
                line.setSubmenu(Some(&submenu));
                submenu
            });
            sync_entries(mtm, &submenu, entries, actions, controller);
        }
    }
    let wanted = entries.len() as isize;
    while menu.numberOfItems() > wanted {
        menu.removeItemAtIndex(menu.numberOfItems() - 1);
    }
}

/// The line is of the kind of the entry: a separator, a line that opens a
/// submenu, a line that leaves the menu open, or another line. A line that
/// leaves the menu open ([`model::stays_open`]) has a view of its own
/// ([`switch_line`]), as wide as its title needs, with a check mark or
/// with none: it is of the kind of an entry with the same title and the
/// same mark. It stays one while a run takes its action.
fn same_kind(item: &NSMenuItem, entry: &Entry) -> bool {
    match entry {
        Entry::Separator => item.isSeparatorItem(),
        Entry::Submenu { .. } => item.hasSubmenu(),
        _ if item.isSeparatorItem() || item.hasSubmenu() => false,
        _ if !model::stays_open(entry) => item.view().is_none(),
        Entry::Item { label, mark, .. } => {
            item.view().is_some()
                && switch_line::has_check(item) == matches!(mark, Mark::Check(_))
                && item.title().to_string() == *label
        }
        _ => false,
    }
}

/// The second line of an item, under its label: the subtitle of the item
/// (macOS 14.4 and later), else a second line of its title, smaller and in
/// the secondary colour.
fn set_subtitle(item: &NSMenuItem, label: &str, subtitle: &str) {
    if item.respondsToSelector(sel!(setSubtitle:)) {
        item.setSubtitle(Some(&NSString::from_str(subtitle)));
        return;
    }
    let string = objc2_foundation::NSMutableAttributedString::new();
    append(&string, label, Some(&NSColor::labelColor()), None);
    append(
        &string,
        &format!("\n{subtitle}"),
        Some(&NSColor::secondaryLabelColor()),
        None,
    );
    item.setAttributedTitle(Some(&string));
}

/// Gives `to` what `from` shows and does. Its submenu stays.
fn copy_line(from: &NSMenuItem, to: &NSMenuItem) {
    to.setTitle(&from.title());
    to.setAttributedTitle(from.attributedTitle().as_deref());
    if to.respondsToSelector(sel!(setSubtitle:)) {
        to.setSubtitle(from.subtitle().as_deref());
    }
    to.setImage(from.image().as_deref());
    to.setToolTip(from.toolTip().as_deref());
    to.setTag(from.tag());
    // SAFETY: the target is the controller, or none, with the action that
    // it has: as [`line_of`] sets them.
    unsafe {
        to.setTarget(from.target().as_deref());
        to.setAction(from.action());
    }
    to.setEnabled(from.isEnabled());
    to.setState(from.state());
}

/// Where the title of each line of `entries` that must not make the menu
/// wider ends, from its left edge, in points: a line with a detail, whose
/// detail ends there, and a line that comes and goes with a count
/// ([`model::comes_and_goes`]), whose label ends there at the latest. The
/// menu is as wide as its lines are without those details and that label.
/// `None`: another line. Empty: no line of the menu is one of them.
///
/// AppKit says how wide a menu is, not how wide the title of a line may be
/// in it. A menu that is never shown, of the same lines without what is
/// cut, says the first; the same menu with the title of one line as wide
/// as that says, in what it is wider by, what the menu draws around that
/// title: the margins, a picture, the arrow of a submenu. Each one is a
/// menu of its own: a menu whose lines changed does not always say its new
/// width. The lines are measured again only when one of them changed.
fn edges(mtm: MainThreadMarker, entries: &[Entry], controller: &Controller) -> Vec<Option<f64>> {
    let is_cut = |entry: &Entry| {
        model::comes_and_goes(entry)
            || matches!(
                entry,
                Entry::Submenu {
                    detail: Some(_),
                    ..
                }
            )
    };
    if !entries.iter().any(is_cut) {
        return Vec::new();
    }
    // The lines as the menu has them without what is cut: with no detail,
    // and with no label on a line that comes and goes. What is behind a
    // line does not make its menu wider.
    let lines: Vec<Entry> = entries
        .iter()
        .map(|entry| match entry {
            Entry::Submenu { label, icon, .. } => Entry::Submenu {
                label: label.clone(),
                detail: None,
                icon: *icon,
                entries: Vec::new(),
            },
            entry => {
                let mut line = entry.clone();
                if let Entry::Item { label, .. } = &mut line
                    && model::comes_and_goes(entry)
                {
                    label.clear();
                }
                line
            }
        })
        .collect();
    let font = NSFont::menuFontOfSize(0.0).pointSize();
    let known = EDGES.with_borrow(|measured| {
        measured
            .as_ref()
            .filter(|measured| measured.lines == lines && measured.font == font)
            .map(|measured| measured.edges.clone())
    });
    known.unwrap_or_else(|| {
        let width = menu_width(mtm, &lines, None, controller);
        let edges: Vec<Option<f64>> = (0..lines.len())
            .map(|index| {
                is_cut(&entries[index]).then(|| {
                    let around = menu_width(mtm, &lines, Some((index, width)), controller) - width;
                    // A point less: AppKit says the widths in whole
                    // points, and the title must not make its line the
                    // widest of the menu by a part of one.
                    width - around - 1.0
                })
            })
            .collect();
        EDGES.set(Some(Measured {
            lines,
            font,
            edges: edges.clone(),
        }));
        edges
    })
}

/// How wide a menu of `lines` is, in points. `wide`: with the title of the
/// line at this place as wide as this, whatever its label is.
fn menu_width(
    mtm: MainThreadMarker,
    lines: &[Entry],
    wide: Option<(usize, f64)>,
    controller: &Controller,
) -> f64 {
    let menu = NSMenu::new(mtm);
    menu.setAutoenablesItems(false);
    for (index, entry) in lines.iter().enumerate() {
        let line = line_of(mtm, entry, None, &mut Vec::new(), controller);
        if matches!(entry, Entry::Submenu { .. }) {
            // The arrow of a line that opens more lines.
            line.setSubmenu(Some(&NSMenu::new(mtm)));
        }
        if let Some((_, width)) = wide.filter(|(at, _)| *at == index)
            && let Entry::Submenu { label, .. } | Entry::Item { label, .. } = entry
        {
            line.setAttributedTitle(Some(&with_detail(label, "", width)));
        }
        menu.addItem(&line);
    }
    menu.size().width
}

/// The line of `entry`, without the lines of its submenu: [`sync_entries`]
/// adds them. The tag of a line with an action is its place in `actions`,
/// plus 1. `edge`: where the title of a line that must not make the menu
/// wider ends ([`edges`]); with none, such a line shows no detail, and its
/// whole label.
fn line_of(
    mtm: MainThreadMarker,
    entry: &Entry,
    edge: Option<f64>,
    actions: &mut Vec<Action>,
    controller: &Controller,
) -> Retained<NSMenuItem> {
    match entry {
        Entry::Separator => NSMenuItem::separatorItem(mtm),
        Entry::Note(text) => {
            let item = titled(mtm, text);
            item.setEnabled(false);
            item
        }
        Entry::Counts { text, room } => {
            // The same kind of title with the counts and with what is in
            // their place: a styled title is some two points wider in a
            // menu than a plain one of the same text.
            let item = titled(mtm, text);
            item.setAttributedTitle(Some(&with_room(text, room)));
            item.setEnabled(false);
            item
        }
        Entry::Item {
            label,
            subtitle,
            action,
            mark,
            icon,
            help,
        } => {
            // A line that comes and goes with a count shows as much of its
            // label as the menu has room for: the menu is no wider with
            // the line than without it.
            let cut = edge
                .filter(|_| model::comes_and_goes(entry))
                .and_then(|edge| model::cut(label, |part| text_width(part) <= edge));
            let label = cut.as_ref().unwrap_or(label);
            let item = titled(mtm, label);
            if let Some(subtitle) = subtitle {
                set_subtitle(&item, label, subtitle);
            }
            if let Some(help) = help {
                item.setToolTip(Some(&NSString::from_str(help)));
            }
            if let Some(picture) = icon.and_then(line_picture) {
                item.setImage(Some(&picture));
            }
            match action {
                Some(action) => {
                    if let Some(of_action) = model::help(action).filter(|_| help.is_none()) {
                        item.setToolTip(Some(&NSString::from_str(&of_action)));
                    }
                    actions.push(action.clone());
                    item.setTag(actions.len() as isize);
                    // SAFETY: `picked:` is a method of the controller
                    // that takes the item. A menu item does not keep
                    // its target alive: a thread-local keeps the
                    // controller for the life of the process.
                    unsafe {
                        item.setTarget(Some(controller));
                        item.setAction(Some(sel!(picked:)));
                    }
                    item.setEnabled(true);
                }
                // A line with no action is disabled ("Log out" during a
                // run), but not one with a sign (a host during a run): a
                // disabled line has a faint picture, and the sign is its
                // colour.
                None => item.setEnabled(!model::draws_disabled(None, *icon)),
            }
            if *mark == Mark::Check(true) {
                item.setState(objc2_app_kit::NSControlStateValueOn);
            }
            if model::stays_open(entry) {
                let check = matches!(mark, Mark::Check(_));
                item.setView(Some(&switch_line::SwitchLine::new(mtm, &item, check)));
            }
            item
        }
        Entry::Submenu {
            label,
            detail,
            icon,
            ..
        } => {
            let item = titled(mtm, label);
            // As much of the detail as the menu has room for after the
            // label: the title ends at the edge, and the menu is no wider
            // for it. With room for none of it, and with an empty detail,
            // the title is the same with nothing after the label: a title
            // that changes its kind while the menu is open makes the menu
            // wider. A label that itself ends past the edge is a plain
            // title.
            if let Some((detail, edge)) = detail.as_deref().zip(edge)
                && text_width(label) <= edge
            {
                let room = edge - text_width(label) - DETAIL_GAP;
                let shown = model::fitted(detail, |part| text_width(part) <= room);
                let title = with_detail(label, shown.as_deref().unwrap_or_default(), edge);
                item.setAttributedTitle(Some(&title));
            }
            if let Some(picture) = icon.and_then(line_picture) {
                item.setImage(Some(&picture));
            }
            item.setEnabled(true);
            item
        }
        Entry::Switch {
            label,
            sign,
            on,
            action,
            enabled,
        } => {
            // A part of a setup: its sign, and a check mark while it is
            // on. A click turns it the other way; with no action, it does
            // nothing, and the line is not disabled, which would make the
            // sign faint.
            let item = titled(mtm, label);
            if let Some(picture) = line_picture(Icon::sign(*sign)) {
                item.setImage(Some(&picture));
            }
            if let Some(action) = action {
                actions.push(action.clone());
                item.setTag(actions.len() as isize);
                // SAFETY: as for an item above: the controller lives for
                // the life of the process.
                unsafe {
                    item.setTarget(Some(controller));
                    item.setAction(Some(sel!(picked:)));
                }
            }
            // A run works on the app: the line waits for its end.
            item.setEnabled(*enabled);
            if *on {
                item.setState(objc2_app_kit::NSControlStateValueOn);
            }
            item
        }
        Entry::Act {
            label,
            sign,
            action,
        } => {
            // A step that a click does: its sign, and no check mark.
            let item = titled(mtm, label);
            if let Some(picture) = line_picture(Icon::sign(*sign)) {
                item.setImage(Some(&picture));
            }
            actions.push(action.clone());
            item.setTag(actions.len() as isize);
            // SAFETY: as for an item above: the controller lives for the
            // life of the process.
            unsafe {
                item.setTarget(Some(controller));
                item.setAction(Some(sel!(picked:)));
            }
            item.setEnabled(true);
            item
        }
        Entry::Stated { label, icon, help } => {
            // Not disabled, which would make the picture faint: a line
            // with no action. A detail (a server of the MCP bridge) has
            // its text in the secondary colour; the line of an app is a
            // line of the menu as the others are.
            let item = titled(mtm, label);
            if let Some(help) = help {
                item.setToolTip(Some(&NSString::from_str(help)));
            }
            if icon.app.is_none() {
                item.setAttributedTitle(Some(&coloured(label, &NSColor::secondaryLabelColor())));
            }
            if let Some(picture) = line_picture(*icon) {
                item.setImage(Some(&picture));
            }
            item.setEnabled(true);
            item
        }
    }
}

fn titled(mtm: MainThreadMarker, title: &str) -> Retained<NSMenuItem> {
    let item = NSMenuItem::new(mtm);
    item.setTitle(&NSString::from_str(title));
    // macOS 27 can hide menu images by default. They carry connection
    // status, including on rows that gain an image during a refresh.
    if item.respondsToSelector(sel!(setPreferredImageVisibility:)) {
        // SAFETY: NSMenuItemImageVisibilityVisible is an NSInteger in AppKit.
        const VISIBLE: isize = 1;
        unsafe {
            let _: () = msg_send![&*item, setPreferredImageVisibility: VISIBLE];
        }
    }
    item
}

/// A title in the font of the menu, in `colour`.
fn coloured(text: &str, colour: &NSColor) -> Retained<objc2_foundation::NSAttributedString> {
    let string = objc2_foundation::NSMutableAttributedString::new();
    append(&string, text, Some(colour), None);
    Retained::into_super(string)
}

/// A title with its detail in the secondary colour, right-aligned at
/// `edge`, in points from the left edge of the title. The title is as wide
/// as that, whatever the detail is, while the label and the detail fit.
fn with_detail(
    label: &str,
    detail: &str,
    edge: f64,
) -> Retained<objc2_foundation::NSAttributedString> {
    let string = objc2_foundation::NSMutableAttributedString::new();
    let style = ends_at(edge);
    append(&string, label, Some(&NSColor::labelColor()), Some(&style));
    append(
        &string,
        &format!("\t{detail}"),
        Some(&NSColor::secondaryLabelColor()),
        Some(&style),
    );
    Retained::into_super(string)
}

/// The title of a line that says `text` in the room of `room`, the counts
/// that it says at other times: as wide as they are, with a tab after the
/// text that ends where `room` does. A text as wide as that or wider has no
/// tab, and its own width. It has no colour of its own: the menu draws it
/// grey as the other lines that only say something.
fn with_room(text: &str, room: &str) -> Retained<objc2_foundation::NSAttributedString> {
    let string = objc2_foundation::NSMutableAttributedString::new();
    let edge = text_width(room);
    if text_width(text) < edge {
        append(&string, &format!("{text}\t"), None, Some(&ends_at(edge)));
    } else {
        append(&string, text, None, None);
    }
    Retained::into_super(string)
}

/// How wide `text` is in the font of the menu, in points.
fn text_width(text: &str) -> f64 {
    use objc2_app_kit::NSAttributedStringNSStringDrawing as _;
    let string = objc2_foundation::NSMutableAttributedString::new();
    append(&string, text, None, None);
    string.size().width
}

/// The style of a title whose tab ends at `edge`, in points from the left
/// edge of the title: what follows the tab is right-aligned there.
fn ends_at(edge: f64) -> Retained<objc2_app_kit::NSMutableParagraphStyle> {
    // SAFETY: a tab with no options: the dictionary is empty.
    let tab = unsafe {
        objc2_app_kit::NSTextTab::initWithTextAlignment_location_options(
            objc2_app_kit::NSTextTab::alloc(),
            objc2_app_kit::NSTextAlignment::Right,
            edge,
            &objc2_foundation::NSDictionary::new(),
        )
    };
    let style = objc2_app_kit::NSMutableParagraphStyle::new();
    style.setTabStops(Some(&NSArray::from_retained_slice(&[tab])));
    style
}

/// Adds `text` in the font of the menu and in `colour` to `string`. With no
/// colour the menu draws the text as it draws a plain title: in the colour
/// of a line, white on a selected one, grey on a disabled one.
fn append(
    string: &objc2_foundation::NSMutableAttributedString,
    text: &str,
    colour: Option<&NSColor>,
    style: Option<&objc2_app_kit::NSParagraphStyle>,
) {
    let font = NSFont::menuFontOfSize(0.0);
    let mut keys: Vec<&objc2_foundation::NSAttributedStringKey> = Vec::new();
    let mut values: Vec<&AnyObject> = Vec::new();
    // SAFETY: the keys are the constants of AppKit, each with a value of
    // its type: a font, a colour, a paragraph style.
    unsafe {
        keys.push(objc2_app_kit::NSFontAttributeName);
        values.push(&font);
        if let Some(colour) = colour {
            keys.push(objc2_app_kit::NSForegroundColorAttributeName);
            values.push(colour);
        }
        if let Some(style) = style {
            keys.push(objc2_app_kit::NSParagraphStyleAttributeName);
            values.push(style);
        }
    }
    let attributes = objc2_foundation::NSDictionary::from_slices(&keys, &values);
    // SAFETY: the attributes are the ones above, with values of their
    // types.
    let part = unsafe {
        objc2_foundation::NSAttributedString::initWithString_attributes(
            objc2_foundation::NSAttributedString::alloc(),
            &NSString::from_str(text),
            Some(&attributes),
        )
    };
    string.appendAttributedString(&part);
}

/// A click on the line with the tag `tag`.
fn picked(tag: isize) {
    let Some((shared, action)) = TRAY.with_borrow(|tray| {
        let tray = tray.as_ref()?;
        let index = usize::try_from(tag).ok()?.checked_sub(1)?;
        Some((Arc::clone(&tray.shared), tray.actions.get(index)?.clone()))
    }) else {
        return;
    };
    match action {
        // On this thread: the menu is the GUI.
        Action::Quit => quit(),
        Action::ManageHosts => {
            if let Some(mtm) = MainThreadMarker::new() {
                hosts_window::show(mtm, &shared);
            }
        }
        action => work(&shared, move |seams| actions::perform(&action, seams)),
    }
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
        let desktop = MacDesktop {
            shared: Arc::clone(&shared),
        };
        let seams = Seams {
            env: &env,
            runner: &SystemRunner,
            program: &program,
            desktop: &desktop,
            runs: &shared.runs,
        };
        let after = job(&seams);
        // The icon shows what the run left at once, and the menu that is
        // open shows its end.
        refresh_now();
        menu_changed_soon();
        // A run may have changed a setup or the context: the menu shows
        // them as they are now, and the sessions as an upload left them.
        shared.ask_apps();
        menu_changed_soon();
        shared.sessions.wake();
        match after {
            After::Nothing => {}
            After::Quit => DispatchQueue::main().exec_async(quit),
            After::Restart => DispatchQueue::main().exec_async(restart),
            After::AskAgain => shared.ask_again(),
        }
    });
}

/// The periodic upload of the Claude Code sessions
/// ([`actions::sessions::periodic`]), on a worker.
fn periodic_upload() {
    if let Some(shared) = with_shared(Arc::clone) {
        work(&shared, |seams| {
            actions::sessions::periodic(seams);
            After::Nothing
        });
    }
}

/// Starts the tray icon again from the new program, and ends this one.
/// The new one waits for this one's lock.
fn restart() {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let arguments = ["tray", "--foreground", "--after-update"].map(std::ffi::OsString::from);
    match super::spawn_tray(&shared.home, &arguments) {
        Ok(_) => quit(),
        Err(error) => {
            warn!(%error, "the tray icon did not start again: it goes on with the program it runs");
        }
    }
}

/// Ends the app: the item leaves the menu bar with it. The runs in work go
/// on as their own processes.
fn quit() {
    info!("the tray icon ends");
    // `terminate` ends the process: server.json goes first.
    crate::local::tray::forget();
    if let Some(mtm) = MainThreadMarker::new() {
        NSApplication::sharedApplication(mtm).terminate(None);
    }
}

/// The alerts of the app come to the front: an app with no Dock icon is
/// not the active one.
#[allow(deprecated)]
fn to_front(mtm: MainThreadMarker) {
    NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
}

/// An alert with `text` and buttons, on the main thread. The index of the
/// button that the person pressed.
fn alert(
    mtm: MainThreadMarker,
    title: &str,
    text: &str,
    buttons: &[&str],
    accessory: Option<&objc2_app_kit::NSView>,
    warning: bool,
) -> usize {
    to_front(mtm);
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(text));
    if warning {
        alert.setAlertStyle(NSAlertStyle::Warning);
    }
    for button in buttons {
        alert.addButtonWithTitle(&NSString::from_str(button));
    }
    if let Some(accessory) = accessory {
        alert.setAccessoryView(Some(accessory));
        alert.layout();
    }
    let pressed = alert.runModal() - NSAlertFirstButtonReturn;
    usize::try_from(pressed).unwrap_or(usize::MAX)
}

/// The desktop of a worker: its alerts run on the main thread, and the
/// worker waits for them.
struct MacDesktop {
    shared: Arc<Shared>,
}

impl Desktop for MacDesktop {
    fn tell(&self, text: &str) {
        let text = text.to_owned();
        run_on_main(move |mtm| {
            alert(mtm, PRODUCT, &text, &["OK"], None, false);
        });
    }

    /// An alert with one text field, its text selected. The note and what
    /// the field holds are the text of the alert.
    fn ask_text(&self, question: &TextQuestion) -> Option<String> {
        let question = question.clone();
        run_on_main(move |mtm| {
            let field = NSTextField::textFieldWithString(&NSString::from_str(&question.text), mtm);
            field.setFrameSize(NSSize::new(300.0, 24.0));
            to_front(mtm);
            let alert = NSAlert::new(mtm);
            alert.setMessageText(&NSString::from_str(&question.title));
            alert.setInformativeText(&NSString::from_str(&question.text_over_field()));
            alert.addButtonWithTitle(&NSString::from_str(&question.yes));
            alert.addButtonWithTitle(&NSString::from_str(&question.no));
            alert.setAccessoryView(Some(&field));
            alert.layout();
            alert.window().setInitialFirstResponder(Some(&field));
            let pressed = alert.runModal();
            (pressed == NSAlertFirstButtonReturn).then(|| field.stringValue().to_string())
        })
    }

    /// The open panel of macOS, in the Downloads folder, with the files of
    /// the first filter's type.
    fn choose_file(&self, question: &FileQuestion) -> Option<PathBuf> {
        let question = question.clone();
        let downloads = self.shared.home.join("Downloads");
        run_on_main(move |mtm| {
            to_front(mtm);
            let panel = NSOpenPanel::openPanel(mtm);
            panel.setCanChooseFiles(true);
            panel.setCanChooseDirectories(false);
            panel.setAllowsMultipleSelection(false);
            panel.setTitle(Some(&NSString::from_str(&question.title)));
            panel.setMessage(Some(&NSString::from_str(&question.title)));
            if let Some(folder) = downloads.to_str() {
                let url = NSURL::fileURLWithPath(&NSString::from_str(folder));
                panel.setDirectoryURL(Some(&url));
            }
            let extension = question
                .filters
                .first()
                .and_then(|(_, pattern)| pattern.rsplit_once('.'))
                .map(|(_, extension)| extension)
                .filter(|extension| !extension.is_empty() && !extension.contains('*'));
            if let Some(extension) = extension {
                let types = NSArray::from_retained_slice(&[NSString::from_str(extension)]);
                #[allow(deprecated)]
                panel.setAllowedFileTypes(Some(&types));
            }
            if panel.runModal() != NSModalResponseOK {
                return None;
            }
            panel
                .URLs()
                .firstObject()
                .and_then(|url| url.path())
                .map(|path| PathBuf::from(path.to_string()))
        })
    }

    fn notify(&self, notice: Notice) {
        actions::log_notice(&notice);
    }

    fn open(&self, url: &str) -> bool {
        crate::bridge::open_url::open_url(url)
    }

    /// The menu shows the steps, also while it is open, with the step that
    /// waits for the person.
    fn status_changed(&self, tracked: &Arc<Tracked>) {
        let _ = tracked;
        menu_changed_soon();
    }

    /// The icon shows the run at once: a disconnect is not connected from
    /// its start.
    fn run_started(&self, tracked: &Arc<Tracked>) {
        self.status_changed(tracked);
        refresh_now();
    }
}

/// An alert of a run that has no tray icon: its end. On the main thread of
/// this run, as the app it is.
pub(super) fn tell(text: &str) {
    let Some(mtm) = MainThreadMarker::new() else {
        warn!(%text, "the end of the run is not shown: not on the main thread");
        return;
    };
    application(mtm);
    alert(mtm, PRODUCT, text, &["OK"], None, false);
}

#[cfg(test)]
mod tests {
    use objc2_app_kit::NSAttributedStringNSStringDrawing as _;

    use super::{text_width, with_detail, with_room};

    /// The menu measures the title of a line to know how wide it is: a
    /// title with a detail is as wide as its edge, so a detail that fits
    /// makes no menu wider.
    #[test]
    fn a_title_with_a_detail_is_as_wide_as_its_edge_whatever_the_detail_is() {
        for detail in ["", "7", "68", "9 new"] {
            let width = with_detail("Upload sessions", detail, 146.0).size().width;
            assert!((width - 146.0).abs() < 0.01, "{detail}: {width}");
        }
    }

    #[test]
    fn a_line_in_the_place_of_another_is_as_wide_as_that_one() {
        let counts = "68 new · 31 uploaded · 2 left out";
        for text in ["Uploading", "Uploading 2 of 68", counts] {
            let width = with_room(text, counts).size().width;
            assert!((width - text_width(counts)).abs() < 0.01, "{text}: {width}");
        }
        // A text wider than the line it stands for is as wide as itself.
        let wide = "Uploading 1234 of 5678";
        let width = with_room(wide, "0 new").size().width;
        assert!((width - text_width(wide)).abs() < 0.01, "{width}");
    }
}
