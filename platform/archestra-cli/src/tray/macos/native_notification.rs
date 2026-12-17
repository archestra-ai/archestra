//! The notifications of macOS itself (Notification Center), the first way
//! the tray icon notifies: a banner in the corner of the screen, kept in
//! Notification Center, with the settings of the person.
//!
//! macOS takes them only from an app that keeps a developer's signature
//! (Developer ID), and asks the person once whether to allow them. The app
//! that the tray icon writes for the brand of a deployment is signed on
//! this computer (ad hoc): macOS refuses its notifications ("Notifications
//! are not allowed for this application"), and so does it for a program
//! that runs outside an app. Then, and when the person did not allow them,
//! the banner of the tray icon shows the text ([`super::banner`]). The log
//! says once which way the notifications go.

use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_foundation::{NSBundle, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationRequest,
    UNUserNotificationCenter,
};

/// Not asked yet in this run.
const UNKNOWN: u8 = 0;
/// macOS posts them.
const POSTED: u8 = 1;
/// macOS refused them, or the person did not allow them: the banner shows
/// each one for the rest of the run.
const REFUSED: u8 = 2;

static STATE: AtomicU8 = AtomicU8::new(UNKNOWN);
/// The number of the next notification: each one has an identifier of its
/// own, so one does not replace the one before.
static NEXT: AtomicU64 = AtomicU64::new(1);

/// What runs when macOS does not post it: the banner. It runs at most once,
/// on any thread.
type Fallback = Box<dyn FnOnce() + Send>;

/// Posts the notification `title` with `body` in Notification Center, or
/// runs `fallback` when macOS does not take it. It returns at once: macOS
/// answers on a thread of its own.
pub(super) fn post(title: &str, body: &str, fallback: Fallback) {
    if STATE.load(Ordering::SeqCst) == REFUSED || !in_an_app() {
        fallback();
        return;
    }
    let fallback = Arc::new(Mutex::new(Some(fallback)));
    let (title, body) = (title.to_owned(), body.to_owned());
    let asked = Arc::clone(&fallback);
    let authorized = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        if !granted.as_bool() {
            if STATE.swap(REFUSED, Ordering::SeqCst) != REFUSED {
                // SAFETY: macOS passes a valid error or null.
                let reason = unsafe { error.as_ref() }.map_or_else(
                    || "not allowed".to_owned(),
                    |error| error.localizedDescription().to_string(),
                );
                tracing::info!(%reason, "macOS shows no notification of the tray icon: its banner shows them");
            }
            run_once(&asked);
            return;
        }
        if STATE.swap(POSTED, Ordering::SeqCst) != POSTED {
            tracing::info!("the notifications of the tray icon are the notifications of macOS");
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&body));
        let identifier = format!("archestra-{}", NEXT.fetch_add(1, Ordering::SeqCst));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&identifier),
            &content,
            None,
        );
        let unposted = Arc::clone(&asked);
        let added = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: macOS passes a valid error or null.
            if let Some(error) = unsafe { error.as_ref() } {
                let reason = error.localizedDescription().to_string();
                tracing::warn!(%reason, "macOS did not post the notification: the banner shows it");
                run_once(&unposted);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&added));
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &authorized,
        );
}

/// The program runs as an app, with an identifier: macOS stops a program
/// that asks for notifications outside one, so it is not asked then.
fn in_an_app() -> bool {
    let bundle = NSBundle::mainBundle();
    bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
}

fn run_once(fallback: &Mutex<Option<Fallback>>) {
    let taken = fallback
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
    if let Some(fallback) = taken {
        fallback();
    }
}
