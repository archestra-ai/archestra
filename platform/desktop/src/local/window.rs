//! The window of `archestra app` on macOS: the system's WebView (WKWebView,
//! through wry) in a window titled "Archestra" (tao), on the main thread of
//! the `archestra app` process. The page is the server's own; the rule of
//! [`super::app::navigation`] keeps the window on it and hands other sites
//! to the default browser. No developer tools in a release build, and a
//! web view with no stored data: the session token lives in the page alone.

use std::convert::Infallible;
use std::path::Path;
use std::sync::mpsc::Receiver;
use std::time::Duration;

use local_server::ServerInfo;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::{NewWindowResponse, WebViewBuilder};

use super::app::{Navigation, navigation};

/// The title of the window: the app, not a page of a browser.
const TITLE: &str = "Archestra";
/// How often the window looks whether its server still runs.
const SERVER_CHECK: Duration = Duration::from_secs(2);

/// What the window shows.
pub(crate) struct Shown<'a> {
    /// The launch link: it signs this window's page in, once.
    pub url: &'a str,
    /// The server of the link, as `server.json` named it.
    pub info: &'a ServerInfo,
    pub server_file: &'a Path,
    /// A message for each request to bring the window to the front.
    pub focus_requests: Receiver<()>,
}

enum UserEvent {
    Focus,
    ServerGone,
}

/// Opens the window and runs it until it closes: the process then ends.
/// Returns only when the window or its web view did not start.
pub(crate) fn open(shown: Shown<'_>) -> Result<Infallible, String> {
    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        // A window in the Dock and the app switcher, even when the program
        // is the tray's, which has none.
        event_loop.set_activation_policy(ActivationPolicy::Regular);
    }
    let window = WindowBuilder::new()
        .with_title(TITLE)
        .with_inner_size(LogicalSize::new(1280.0, 840.0))
        .with_min_inner_size(LogicalSize::new(640.0, 480.0))
        .build(&event_loop)
        .map_err(|error| format!("the window: {error}"))?;
    let port = shown.info.port;
    let webview = WebViewBuilder::new()
        .with_url(shown.url)
        // Nothing of the page is kept on disk: its session token goes with
        // the window.
        .with_incognito(true)
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(move |url| match navigation(&url, port) {
            Navigation::Stay => true,
            Navigation::System => {
                elsewhere(url);
                false
            }
            Navigation::Refuse => {
                refused(&url);
                false
            }
        })
        .with_new_window_req_handler(move |url, _| {
            match navigation(&url, port) {
                // The app's own page in a new window: in the browser, which
                // a launch link (the sidebar's address) signs in. A second
                // window of the app would have no session.
                Navigation::System | Navigation::Stay => elsewhere(url),
                Navigation::Refuse => refused(&url),
            }
            NewWindowResponse::Deny
        })
        .build(&window)
        .map_err(|error| format!("the web view: {error}"))?;

    forward_focus_requests(shown.focus_requests, event_loop.create_proxy());
    watch_server(
        shown.server_file.to_path_buf(),
        shown.info.clone(),
        event_loop.create_proxy(),
    );
    tracing::info!(port, "the Archestra window is open");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        // The web view lives as long as the loop.
        let _ = &webview;
        match event {
            Event::NewEvents(StartCause::Init) => {
                menu::install();
                // Started from the tray, the program is not the active app:
                // without this the window opens behind the others.
                window.set_focus();
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => *control_flow = ControlFlow::Exit,
            Event::UserEvent(UserEvent::Focus) => {
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
            }
            Event::UserEvent(UserEvent::ServerGone) => {
                tracing::info!("the Archestra app stopped: its window closes");
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    })
}

/// Another site: the default browser opens it, off the main thread.
fn elsewhere(url: String) {
    std::thread::spawn(move || {
        if !crate::bridge::open_url::open_url(&url) {
            tracing::warn!("the browser did not open a link of the Archestra window");
        }
    });
}

/// An address the window neither shows nor hands on: only its scheme goes
/// to the log.
fn refused(url: &str) {
    let scheme = url.split_once(':').map_or("", |(scheme, _)| scheme);
    tracing::warn!(scheme, "the Archestra window does not open this address");
}

fn forward_focus_requests(
    requests: Receiver<()>,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) {
    std::thread::spawn(move || {
        while requests.recv().is_ok() {
            if proxy.send_event(UserEvent::Focus).is_err() {
                break;
            }
        }
    });
}

/// Closes the window once `server.json` is gone or names another server.
fn watch_server(
    path: std::path::PathBuf,
    info: ServerInfo,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(SERVER_CHECK);
            if !ServerInfo::read(&path).is_ok_and(|now| now == info) {
                let _ = proxy.send_event(UserEvent::ServerGone);
                break;
            }
        }
    });
}

/// The menu bar of the window: without it, the keys of copy, paste, undo
/// and select all do nothing in the page, and Cmd-Q and Cmd-W neither.
mod menu {
    use objc2::rc::Retained;
    use objc2::runtime::Sel;
    use objc2::{MainThreadMarker, MainThreadOnly, sel};
    use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
    use objc2_foundation::NSString;

    pub(super) fn install() {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let bar = NSMenu::new(mtm);
        let app = submenu(mtm, &bar, super::TITLE);
        app.addItem(&item(mtm, "Hide Archestra", sel!(hide:), "h"));
        app.addItem(&NSMenuItem::separatorItem(mtm));
        app.addItem(&item(mtm, "Quit Archestra", sel!(terminate:), "q"));
        let edit = submenu(mtm, &bar, "Edit");
        edit.addItem(&item(mtm, "Undo", sel!(undo:), "z"));
        // An upper-case key is the key with Shift.
        edit.addItem(&item(mtm, "Redo", sel!(redo:), "Z"));
        edit.addItem(&NSMenuItem::separatorItem(mtm));
        edit.addItem(&item(mtm, "Cut", sel!(cut:), "x"));
        edit.addItem(&item(mtm, "Copy", sel!(copy:), "c"));
        edit.addItem(&item(mtm, "Paste", sel!(paste:), "v"));
        edit.addItem(&item(mtm, "Select All", sel!(selectAll:), "a"));
        let view = submenu(mtm, &bar, "View");
        view.addItem(&item(mtm, "Reload", sel!(reload:), "r"));
        let window = submenu(mtm, &bar, "Window");
        window.addItem(&item(mtm, "Minimize", sel!(performMiniaturize:), "m"));
        window.addItem(&item(mtm, "Close", sel!(performClose:), "w"));
        NSApplication::sharedApplication(mtm).setMainMenu(Some(&bar));
    }

    fn submenu(mtm: MainThreadMarker, bar: &NSMenu, title: &str) -> Retained<NSMenu> {
        let title = NSString::from_str(title);
        let menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &title);
        let line = NSMenuItem::new(mtm);
        line.setTitle(&title);
        line.setSubmenu(Some(&menu));
        bar.addItem(&line);
        menu
    }

    /// A line that sends `action` to whatever has the focus: the page.
    fn item(mtm: MainThreadMarker, title: &str, action: Sel, key: &str) -> Retained<NSMenuItem> {
        // SAFETY: each action is a selector of the standard responders.
        unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str(title),
                Some(action),
                &NSString::from_str(key),
            )
        }
    }
}
