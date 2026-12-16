//! The notifications of the app on macOS: the User Notifications framework
//! (`UNUserNotificationCenter`), so that the Notification Center shows
//! them under the name and the icon of the app. A click on one only
//! closes it. The first notification asks the person to allow them; the
//! answer is in System Settings > Notifications, under the app.
//!
//! Only an app has notifications: the framework needs the identifier of
//! the bundle (`ai.archestra.connect`). The tray icon runs as
//! `~/Applications/Archestra.app` ([`super::super::launcher`]). A tray icon
//! that runs as the bare program has no notifications; [`post`] says so,
//! and the caller shows the notice another way.

use std::cell::RefCell;
use std::sync::atomic::{AtomicU64, Ordering};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, ProtocolObject};
use objc2::{AllocAnyThread, define_class, msg_send};
use objc2_foundation::{NSBundle, NSError, NSObjectProtocol, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use tracing::{info, warn};

thread_local! {
    /// The delegate of the notification center, which holds it weakly.
    static DELEGATE: RefCell<Option<Retained<Delegate>>> = const { RefCell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - The methods use no state, so any thread may call them.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "ArchestraNotificationDelegate"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        /// A notification while the app is the active one (after one of
        /// its alerts): it shows as a banner too. Without this, macOS
        /// shows no banner for the active app.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion_handler
                .call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List,));
        }

        /// A click on a notification: it closes, and nothing else happens.
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            _response: &UNNotificationResponse,
            completion_handler: &block2::DynBlock<dyn Fn()>,
        ) {
            completion_handler.call(());
        }
    }
);

impl Delegate {
    fn new() -> Retained<Self> {
        // SAFETY: `init` of `NSObject` takes no argument.
        unsafe { msg_send![Self::alloc(), init] }
    }
}

/// This process is an app: the framework has a bundle identifier to show
/// the notifications under.
fn is_app() -> bool {
    NSBundle::mainBundle().bundleIdentifier().is_some()
}

/// Sets the delegate of the notification center, on the main thread at the
/// start of the tray icon: macOS gives it the clicks on the notifications
/// from then on. Nothing in a process that is not an app.
pub(super) fn install() {
    if !is_app() {
        info!("the program does not run as an app: it has no notifications");
        return;
    }
    let delegate = Delegate::new();
    UNUserNotificationCenter::currentNotificationCenter()
        .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    DELEGATE.with_borrow_mut(|kept| *kept = Some(delegate));
}

/// Shows a notification with `title` and `text`, from any thread. `false`:
/// this process is not an app, so it has no notifications. When the person
/// turned them off for the app, `refused` runs (on a queue of the
/// framework), and the log says so.
pub(super) fn post(title: &str, text: &str, refused: impl Fn() + 'static) -> bool {
    if !is_app() {
        return false;
    }
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let identifier = format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let (title, text) = (title.to_owned(), text.to_owned());
    // The center asks the person once; later it gives the answer at once.
    let allowed = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        if !granted.as_bool() {
            // SAFETY: the framework gives a valid `NSError` or null.
            let why = unsafe { error.as_ref() }
                .map(|error| error.localizedDescription().to_string())
                .unwrap_or_else(|| "they are turned off for the app".to_owned());
            warn!(text = %text, %why, "the notification is not shown");
            refused();
            return;
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&text));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&identifier),
            &content,
            None,
        );
        let shown_text = text.clone();
        let shown = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: the framework gives a valid `NSError` or null.
            if let Some(error) = unsafe { error.as_ref() } {
                let why = error.localizedDescription().to_string();
                warn!(text = %shown_text, %why, "the notification could not be shown");
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&shown));
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &allowed);
    true
}
