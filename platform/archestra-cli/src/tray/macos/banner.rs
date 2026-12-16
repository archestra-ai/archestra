//! The notifications of the tray icon on macOS: a banner of its own, a
//! small panel at the top right of the screen with the icon of the app,
//! the name of the product and the text. It fades out after a few seconds;
//! a click on it closes it and opens the menu of the item.
//!
//! The Notification Center of macOS takes notifications only from an app
//! that a developer signed (Developer ID). The app of the tray icon is
//! signed on this computer for itself (ad hoc), so macOS refuses them, and
//! `osascript` shows them as the notifications of Script Editor, which a
//! click opens. The banner needs no permission and opens nothing else.

use std::cell::RefCell;
use std::time::Duration;

use dispatch2::{DispatchQueue, DispatchTime};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject};
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSColor, NSEvent, NSFont, NSImage, NSImageScaling,
    NSImageView, NSPanel, NSResponder, NSScreen, NSStatusWindowLevel, NSTextField, NSView,
    NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView,
    NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};

/// The width of the banner, in points, as the banners of macOS.
const WIDTH: f64 = 360.0;
/// The space around the content.
const PADDING: f64 = 14.0;
const ICON: f64 = 36.0;
/// The space between the icon and the text.
const GAP: f64 = 10.0;
/// The space between the banner and the edges of the screen.
const MARGIN: f64 = 12.0;
/// The steps of the fade out, and the time of each.
const FADE_STEPS: u32 = 8;
const FADE_STEP: Duration = Duration::from_millis(25);

thread_local! {
    /// The banner on the screen, with its number: a timer that ends it
    /// ends only that one, not a later banner.
    static SHOWN: RefCell<Option<(u64, Retained<NSPanel>)>> = const { RefCell::new(None) };
    static NEXT: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

define_class!(
    // SAFETY:
    // - `NSVisualEffectView` has no rules for its subclasses that this one
    //   breaks.
    // - `MainThreadOnly`: AppKit calls a view on the main thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSVisualEffectView, NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayBanner"]
    struct BannerView;

    impl BannerView {
        /// A click on the banner: it closes, and the menu of the item opens.
        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, _event: &NSEvent) {
            // After this click: the panel must outlive the event that its
            // view handles now, and the menu runs its own loop of events.
            // Only this banner closes, not one that took its place since.
            let Some(number) = shown_number() else {
                return;
            };
            DispatchQueue::main().exec_async(move || {
                close_if(number);
                if let Some(mtm) = MainThreadMarker::new() {
                    super::open_menu(mtm);
                }
            });
        }

        /// The first click counts: the app of the tray icon is not the
        /// active one.
        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool {
            true
        }
    }
);

/// Shows a banner with `title` over `text`, in the place of the one that
/// is on the screen. `warning`: something did not work; the banner has the
/// warning sign in the place of the icon of the app.
pub(super) fn show(mtm: MainThreadMarker, title: &str, text: &str, warning: bool) {
    close();
    let text_width = WIDTH - PADDING - ICON - GAP - PADDING;
    let title_field = NSTextField::labelWithString(&NSString::from_str(title), mtm);
    title_field.setFont(Some(&NSFont::boldSystemFontOfSize(13.0)));
    let title_height = title_field.fittingSize().height;
    let body = NSTextField::wrappingLabelWithString(&NSString::from_str(text), mtm);
    body.setFont(Some(&NSFont::systemFontOfSize(13.0)));
    body.setTextColor(Some(&NSColor::secondaryLabelColor()));
    body.setPreferredMaxLayoutWidth(text_width);
    body.setSelectable(false);
    let body_height = body.fittingSize().height;
    let height = (PADDING + title_height + 2.0 + body_height + PADDING).max(PADDING * 2.0 + ICON);

    let content = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(WIDTH, height));
    // SAFETY: `initWithFrame:` of a view takes a rectangle.
    let view: Retained<BannerView> =
        unsafe { msg_send![BannerView::alloc(mtm), initWithFrame: content] };
    view.setMaterial(NSVisualEffectMaterial::Popover);
    view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
    view.setState(NSVisualEffectState::Active);
    round_corners(&view);

    let icon = NSImageView::new(mtm);
    icon.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
    icon.setImage(image(mtm, warning).as_deref());
    icon.setFrame(NSRect::new(
        NSPoint::new(PADDING, height - PADDING - ICON),
        NSSize::new(ICON, ICON),
    ));
    view.addSubview(&icon);
    let left = PADDING + ICON + GAP;
    title_field.setFrame(NSRect::new(
        NSPoint::new(left, height - PADDING - title_height),
        NSSize::new(text_width, title_height),
    ));
    view.addSubview(&title_field);
    body.setFrame(NSRect::new(
        NSPoint::new(left, PADDING),
        NSSize::new(text_width, body_height),
    ));
    view.addSubview(&body);

    let panel = panel(mtm, content);
    panel.setContentView(Some(&view));
    panel.setFrameOrigin(origin(mtm, NSSize::new(WIDTH, height)));
    panel.orderFrontRegardless();

    let number = NEXT.with(|next| {
        let number = next.get() + 1;
        next.set(number);
        number
    });
    SHOWN.with_borrow_mut(|shown| *shown = Some((number, panel)));
    let _ = DispatchQueue::main().after(after(shown_for(text)), move || fade(number, FADE_STEPS));
}

/// How long a banner stays: longer for a longer text, at most 15 seconds.
fn shown_for(text: &str) -> Duration {
    let words = text.split_whitespace().count() as u64;
    Duration::from_secs((5 + words / 5).min(15))
}

/// The panel of a banner: no frame, never the key window, over the other
/// windows, on every space and over a full-screen app.
fn panel(mtm: MainThreadMarker, content: NSRect) -> Retained<NSPanel> {
    let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
        NSPanel::alloc(mtm),
        content,
        NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
        NSBackingStoreType::Buffered,
        false,
    );
    // SAFETY: the panel is kept in `SHOWN` and ordered out, never closed:
    // AppKit must not release it as well.
    unsafe { panel.setReleasedWhenClosed(false) };
    panel.setFloatingPanel(true);
    panel.setBecomesKeyOnlyIfNeeded(true);
    panel.setHidesOnDeactivate(false);
    panel.setLevel(NSStatusWindowLevel);
    panel.setOpaque(false);
    panel.setBackgroundColor(Some(&NSColor::clearColor()));
    panel.setHasShadow(true);
    panel.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    panel
}

/// The corners of the banner are round, as those of macOS.
fn round_corners(view: &NSView) {
    view.setWantsLayer(true);
    // SAFETY: a view that wants a layer has a `CALayer`, whose
    // `cornerRadius` is a `CGFloat` and `masksToBounds` a `BOOL`.
    unsafe {
        let layer: Option<Retained<AnyObject>> = msg_send![view, layer];
        if let Some(layer) = layer {
            let _: () = msg_send![&*layer, setCornerRadius: 16.0_f64];
            let _: () = msg_send![&*layer, setMasksToBounds: true];
        }
    }
}

/// The icon of the app (the icon of the deployment), or the warning sign.
fn image(mtm: MainThreadMarker, warning: bool) -> Option<Retained<NSImage>> {
    if warning {
        return NSImage::imageNamed(&NSString::from_str("NSCaution"));
    }
    NSApplication::sharedApplication(mtm).applicationIconImage()
}

/// The top right corner of the screen of the menu bar, under it.
fn origin(mtm: MainThreadMarker, size: NSSize) -> NSPoint {
    let screens = NSScreen::screens(mtm);
    // The first screen has the menu bar.
    let Some(screen) = screens.firstObject() else {
        return NSPoint::new(0.0, 0.0);
    };
    let visible = screen.visibleFrame();
    NSPoint::new(
        visible.origin.x + visible.size.width - size.width - MARGIN,
        visible.origin.y + visible.size.height - size.height - MARGIN,
    )
}

/// Fades the banner `number` out, one step at a time, and closes it. A
/// later banner stays.
fn fade(number: u64, steps_left: u32) {
    let Some(panel) = SHOWN.with_borrow(|shown| {
        shown
            .as_ref()
            .filter(|(shown, _)| *shown == number)
            .map(|(_, panel)| panel.clone())
    }) else {
        return;
    };
    if steps_left == 0 {
        close();
        return;
    }
    panel.setAlphaValue(f64::from(steps_left - 1) / f64::from(FADE_STEPS));
    let _ = DispatchQueue::main().after(after(FADE_STEP), move || fade(number, steps_left - 1));
}

/// The number of the banner on the screen.
fn shown_number() -> Option<u64> {
    SHOWN.with_borrow(|shown| shown.as_ref().map(|(number, _)| *number))
}

/// Takes the banner `number` off the screen, when it is the one there.
fn close_if(number: u64) {
    if shown_number() == Some(number) {
        close();
    }
}

/// Takes the banner off the screen.
fn close() {
    if let Some((_, panel)) = SHOWN.with_borrow_mut(Option::take) {
        panel.orderOut(None);
    }
}

/// The time `delay` from now.
fn after(delay: Duration) -> DispatchTime {
    DispatchTime::NOW.time(i64::try_from(delay.as_nanos()).unwrap_or(i64::MAX))
}
