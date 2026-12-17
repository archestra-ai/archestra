//! A line of the menu that turns a switch and leaves the menu open: "Start
//! at login" and the parts of "Choose what to connect"
//! ([`Action::keeps_menu_open`]).
//!
//! AppKit closes a menu at the click on a line with an action, and it has no
//! setting to keep one open. A line with a view of its own takes the click
//! itself, and the menu stays. The view draws the line as AppKit draws a
//! menu line: the title in the font of menus, the check mark, the selection
//! under the pointer. Its places come from AppKit too ([`Metrics`]): the
//! menus of each version of macOS have their own.
//!
//! The item has a check mark of the same width for its two states, an
//! empty one while it is off: AppKit then keeps the column of check marks
//! in the menu whether the switch is on or off, and the titles of the other
//! lines do not move when it turns.
//!
//! The menu item keeps its title, state, tag and action: AppKit reads them
//! for the keyboard and for VoiceOver, and [`super::copy_line`] changes them
//! while the menu is open.
//!
//! [`Action::keeps_menu_open`]: crate::tray::model::Action::keeps_menu_open

use std::cell::OnceCell;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject};
use objc2::{
    AllocAnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
};
use objc2_app_kit::{
    NSAutoresizingMaskOptions, NSColor, NSControlStateValueOff, NSControlStateValueOn, NSEvent,
    NSFont, NSImage, NSImageSymbolConfiguration, NSImageView, NSMenu, NSMenuItem, NSResponder,
    NSTextField, NSView, NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState,
    NSVisualEffectView,
};
use objc2_foundation::{
    NSOperatingSystemVersion, NSPoint, NSProcessInfo, NSRect, NSSize, NSString,
};

/// How far a label draws its text from its edge, in points.
const LABEL_INSET: f64 = 2.0;
/// How far the selection stays from the edges of the menu, in points.
const SELECTION_INSET: f64 = 5.0;
/// The size of the check mark, in points, and the space between the check
/// mark and the title.
const CHECK_SIZE: f64 = 10.5;
const CHECK_GAP: f64 = 2.0;

/// What a line holds.
pub(super) struct Parts {
    selection: Retained<NSVisualEffectView>,
    title: Retained<NSTextField>,
    check: Retained<NSImageView>,
}

define_class!(
    // SAFETY:
    // - `NSView` has no rules for its subclasses that this one breaks.
    // - `MainThreadOnly`: AppKit calls a view on the main thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTraySwitchLine"]
    #[ivars = Parts]
    pub(super) struct SwitchLine;

    impl SwitchLine {
        /// The line is drawn: it shows its item as it is now.
        #[unsafe(method(viewWillDraw))]
        fn view_will_draw(&self) {
            // SAFETY: `viewWillDraw` of `NSView` takes no arguments.
            let _: () = unsafe { msg_send![super(self), viewWillDraw] };
            self.lay_out();
        }

        /// The click: the switch turns, and the menu stays open. The line
        /// shows the new state at once; the menu shows what the run did.
        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, _event: &NSEvent) {
            // The lines first follow the state as it is now: a run that
            // ended a moment ago changed the action of this one.
            super::menu_changed();
            let Some(item) = self.enclosingMenuItem() else {
                return;
            };
            if !item.isEnabled() || item.action().is_none() {
                return;
            }
            let on = item.state() == NSControlStateValueOn;
            item.setState(if on {
                NSControlStateValueOff
            } else {
                NSControlStateValueOn
            });
            self.setNeedsDisplay(true);
            super::picked(item.tag());
        }
    }
);

impl SwitchLine {
    /// A line for `item`, whose title, state and action are set already.
    pub(super) fn new(mtm: MainThreadMarker, item: &NSMenuItem) -> Retained<Self> {
        let metrics = metrics(mtm);
        let title = NSTextField::labelWithString(&item.title(), mtm);
        title.setFont(Some(&NSFont::menuFontOfSize(0.0)));
        title.sizeToFit();
        let width = metrics.title + title.frame().size.width - LABEL_INSET * 2.0 + metrics.edge;
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(width, metrics.row));

        let selection = NSVisualEffectView::new(mtm);
        selection.setMaterial(NSVisualEffectMaterial::Selection);
        selection.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
        selection.setState(NSVisualEffectState::Active);
        selection.setEmphasized(true);
        selection.setFrame(NSRect::new(
            NSPoint::new(SELECTION_INSET, 0.0),
            NSSize::new(width - SELECTION_INSET * 2.0, metrics.row),
        ));
        selection.setAutoresizingMask(NSAutoresizingMaskOptions::ViewWidthSizable);
        selection.setHidden(true);
        round_corners(&selection, metrics.corner);

        let mark = check_mark();
        let check = NSImageView::new(mtm);
        check.setImage(mark.as_deref());
        // The column of check marks stays as wide for the two states.
        if let Some(mark) = &mark {
            // SAFETY: an image, not nil.
            unsafe { item.setOnStateImage(Some(mark)) };
            item.setOffStateImage(Some(&empty_like(mark)));
        }

        let this = Self::alloc(mtm).set_ivars(Parts {
            selection,
            title,
            check,
        });
        // SAFETY: `initWithFrame:` of a view takes a rectangle.
        let this: Retained<Self> = unsafe { msg_send![super(this), initWithFrame: frame] };
        this.setAutoresizingMask(NSAutoresizingMaskOptions::ViewWidthSizable);
        let parts = this.ivars();
        this.addSubview(&parts.selection);
        this.addSubview(&parts.check);
        this.addSubview(&parts.title);
        this
    }

    /// Shows the item: its title and check mark in the colour of its state,
    /// on the selection while the pointer is on it.
    fn lay_out(&self) {
        let Some(item) = self.enclosingMenuItem() else {
            return;
        };
        let mtm = self.mtm();
        let metrics = metrics(mtm);
        let parts = self.ivars();
        let lit = item.isHighlighted() && item.isEnabled();
        let colour = if !item.isEnabled() {
            NSColor::disabledControlTextColor()
        } else if lit {
            NSColor::selectedMenuItemTextColor()
        } else {
            NSColor::labelColor()
        };
        parts.selection.setHidden(!lit);
        // Where AppKit puts the titles of a menu with check marks.
        let leading = metrics.title;
        let height = self.bounds().size.height;
        parts.title.setStringValue(&item.title());
        parts.title.setTextColor(Some(&colour));
        parts.title.sizeToFit();
        let size = parts.title.frame().size;
        parts.title.setFrameOrigin(NSPoint::new(
            leading - LABEL_INSET,
            ((height - size.height) / 2.0).round(),
        ));
        parts.check.setHidden(item.state() != NSControlStateValueOn);
        parts.check.setContentTintColor(Some(&colour));
        let size = parts
            .check
            .image()
            .map_or(NSSize::new(0.0, 0.0), |image| image.size());
        parts.check.setFrame(NSRect::new(
            NSPoint::new(
                leading - CHECK_GAP - size.width,
                (height - size.height) / 2.0,
            ),
            size,
        ));
    }
}

/// The places of a menu line on this version of macOS, as AppKit lays out
/// menus: read once, from the sizes of menus that are never shown.
#[derive(Clone, Copy)]
struct Metrics {
    /// The height of a line.
    row: f64,
    /// Where a title starts, after the column of check marks, and the
    /// space after the end of a title.
    title: f64,
    edge: f64,
    /// The radius of the corners of the selection.
    corner: f64,
}

thread_local! {
    static METRICS: OnceCell<Metrics> = const { OnceCell::new() };
}

fn metrics(mtm: MainThreadMarker) -> Metrics {
    METRICS.with(|metrics| *metrics.get_or_init(|| measure(mtm)))
}

/// A menu with no check mark has as much space before a title as after it;
/// the column of check marks makes it wider by its own width.
fn measure(mtm: MainThreadMarker) -> Metrics {
    const TITLE: &str = "Start at login";
    let mark = check_mark();
    let size = |lines: usize, checked: bool| {
        let menu = NSMenu::new(mtm);
        for _ in 0..lines {
            let item = NSMenuItem::new(mtm);
            item.setTitle(&NSString::from_str(TITLE));
            if checked {
                if let Some(mark) = &mark {
                    // SAFETY: an image, not nil.
                    unsafe { item.setOnStateImage(Some(mark)) };
                }
                item.setState(NSControlStateValueOn);
            }
            menu.addItem(&item);
        }
        menu.size()
    };
    let one = size(1, false);
    let two = size(2, false);
    let checked = size(1, true);
    let title = NSTextField::labelWithString(&NSString::from_str(TITLE), mtm);
    title.setFont(Some(&NSFont::menuFontOfSize(0.0)));
    title.sizeToFit();
    let text = title.frame().size.width - LABEL_INSET * 2.0;
    let edge = ((one.width - text) / 2.0).round();
    // The menus of macOS 26 have rounder corners.
    let tahoe =
        NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(NSOperatingSystemVersion {
            majorVersion: 26,
            minorVersion: 0,
            patchVersion: 0,
        });
    Metrics {
        row: two.height - one.height,
        title: edge + (checked.width - one.width),
        edge,
        corner: if tahoe { 7.0 } else { 4.0 },
    }
}

/// The check mark of a menu line: the symbol that AppKit draws, as a
/// template that takes the colour of the text.
fn check_mark() -> Option<Retained<NSImage>> {
    // SAFETY: the weight is the constant of AppKit.
    let weight = unsafe { objc2_app_kit::NSFontWeightBold };
    let configuration =
        NSImageSymbolConfiguration::configurationWithPointSize_weight(CHECK_SIZE, weight);
    NSImage::imageWithSystemSymbolName_accessibilityDescription(
        &NSString::from_str("checkmark"),
        None,
    )?
    .imageWithSymbolConfiguration(&configuration)
}

/// An empty image of the size of `image`.
fn empty_like(image: &NSImage) -> Retained<NSImage> {
    NSImage::initWithSize(NSImage::alloc(), image.size())
}

/// The corners of the selection are round, as those of a menu's.
fn round_corners(view: &NSView, radius: f64) {
    view.setWantsLayer(true);
    // SAFETY: a view that wants a layer has a `CALayer`, whose
    // `cornerRadius` is a `CGFloat` and `masksToBounds` a `BOOL`.
    unsafe {
        let layer: Option<Retained<AnyObject>> = msg_send![view, layer];
        if let Some(layer) = layer {
            let _: () = msg_send![&*layer, setCornerRadius: radius];
            let _: () = msg_send![&*layer, setMasksToBounds: true];
        }
    }
}
