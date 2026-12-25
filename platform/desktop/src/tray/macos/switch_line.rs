//! A line of the menu whose click leaves the menu open
//! ([`stays_open`]): a switch with a check mark (the parts of "Choose what
//! to connect"), and a host, which the click connects or disconnects.
//!
//! AppKit closes a menu at the click on a line with an action, and it has no
//! setting to keep one open. A line with a view of its own takes the click
//! itself, and the menu stays. The view draws the line as AppKit draws a
//! menu line: the picture, the title in the font of menus, the check mark,
//! the selection under the pointer. Its places come from AppKit too
//! ([`Metrics`]): the menus of each version of macOS have their own.
//!
//! A switch has a check mark of the same width for its two states, an
//! empty one while it is off: AppKit then keeps the column of check marks
//! in the menu whether the switch is on or off, and the titles of the other
//! lines do not move when it turns. A host has no check mark: its sign is
//! its picture, and the menu shows the run that the click starts.
//!
//! The menu item keeps its title, picture, state, tag, action and help:
//! AppKit reads them for the keyboard and for VoiceOver, and
//! [`super::copy_line`] changes them while the menu is open.
//!
//! [`stays_open`]: crate::tray::model::stays_open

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
/// The space between the picture of a line and its title, in points, where
/// AppKit does not say it ([`measure`]).
const PICTURE_GAP: f64 = 6.0;

/// What a line holds.
pub(super) struct Parts {
    selection: Retained<NSVisualEffectView>,
    picture: Retained<NSImageView>,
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

        /// The click: the run of the line starts, and the menu stays
        /// open. A switch shows its new state at once; the menu shows what
        /// the run does, and what it did.
        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, _event: &NSEvent) {
            // The lines first follow the state as it is now: a run that
            // ended a moment ago changed the action of this one. A line
            // that the state replaced is in no menu, and does nothing.
            super::menu_changed();
            let Some(item) = self.enclosingMenuItem() else {
                return;
            };
            if !item.isEnabled() || item.action().is_none() {
                return;
            }
            if has_check(&item) {
                let on = item.state() == NSControlStateValueOn;
                item.setState(if on {
                    NSControlStateValueOff
                } else {
                    NSControlStateValueOn
                });
                self.setNeedsDisplay(true);
            }
            super::picked(item.tag());
        }
    }
);

impl SwitchLine {
    /// A line for `item`, whose title, picture, state and action are set
    /// already. `check`: the line is a switch, with a check mark while it
    /// is on.
    pub(super) fn new(mtm: MainThreadMarker, item: &NSMenuItem, check: bool) -> Retained<Self> {
        let metrics = metrics(mtm);
        let title = NSTextField::labelWithString(&item.title(), mtm);
        title.setFont(Some(&NSFont::menuFontOfSize(0.0)));
        title.sizeToFit();
        let marks = if check { metrics.marks } else { 0.0 };
        let picture = item
            .image()
            .map_or(0.0, |picture| picture.size().width + metrics.gap);
        let text = title.frame().size.width - LABEL_INSET * 2.0;
        let width = metrics.edge + marks + picture + text + metrics.edge;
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

        let mark = check.then(check_mark).flatten();
        let check_view = NSImageView::new(mtm);
        check_view.setImage(mark.as_deref());
        check_view.setHidden(true);
        if check {
            // The column of check marks stays as wide for the two states.
            let size = mark
                .as_ref()
                .map_or_else(|| NSSize::new(CHECK_SIZE, CHECK_SIZE), |mark| mark.size());
            if let Some(mark) = &mark {
                // SAFETY: an image, not nil.
                unsafe { item.setOnStateImage(Some(mark)) };
            }
            item.setOffStateImage(Some(&NSImage::initWithSize(NSImage::alloc(), size)));
        }
        let picture = NSImageView::new(mtm);
        picture.setHidden(true);

        let this = Self::alloc(mtm).set_ivars(Parts {
            selection,
            picture,
            title,
            check: check_view,
        });
        // SAFETY: `initWithFrame:` of a view takes a rectangle.
        let this: Retained<Self> = unsafe { msg_send![super(this), initWithFrame: frame] };
        this.setAutoresizingMask(NSAutoresizingMaskOptions::ViewWidthSizable);
        let parts = this.ivars();
        this.addSubview(&parts.selection);
        this.addSubview(&parts.check);
        this.addSubview(&parts.picture);
        this.addSubview(&parts.title);
        this
    }

    /// Shows the item: its picture, its title and its check mark in the
    /// colour of its state, on the selection while the pointer is on it,
    /// each where AppKit puts it in a line: after the column of check
    /// marks, in a menu that has one, the picture, then the title.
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
        let height = self.bounds().size.height;
        let mut leading = metrics.edge;
        if has_marks(&item) {
            leading += metrics.marks;
        }
        parts
            .check
            .setHidden(!has_check(&item) || item.state() != NSControlStateValueOn);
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
        let picture = item.image();
        parts.picture.setHidden(picture.is_none());
        if let Some(picture) = &picture {
            // The same picture is not set again: a view that is drawn does
            // not ask to be drawn once more.
            let shown = parts.picture.image();
            if shown.as_deref().map(std::ptr::from_ref) != Some(std::ptr::from_ref(&**picture)) {
                parts.picture.setImage(Some(picture));
            }
            let size = picture.size();
            parts.picture.setFrame(NSRect::new(
                NSPoint::new(leading, ((height - size.height) / 2.0).round()),
                size,
            ));
            leading += size.width + metrics.gap;
        }
        parts.title.setStringValue(&item.title());
        parts.title.setTextColor(Some(&colour));
        parts.title.sizeToFit();
        let size = parts.title.frame().size;
        parts.title.setFrameOrigin(NSPoint::new(
            leading - LABEL_INSET,
            ((height - size.height) / 2.0).round(),
        ));
        // What the picture stands for, in words, when the pointer rests on
        // the line: AppKit shows the help of an item only for a line that
        // it draws itself.
        let help = item.toolTip();
        if self.toolTip() != help {
            self.setToolTip(help.as_deref());
        }
    }
}

/// The line of `item` is a switch, with a check mark while it is on: it has
/// a picture for the state that is off too ([`SwitchLine::new`]), which no
/// other line of the menu has.
pub(super) fn has_check(item: &NSMenuItem) -> bool {
    item.offStateImage().is_some()
}

/// The menu of `item` has a column of check marks: one of its lines shows
/// a picture for its state. AppKit moves every line of the menu after that
/// column then.
fn has_marks(item: &NSMenuItem) -> bool {
    // SAFETY: the menu of an item is alive while the item is in it, and
    // the item is drawn in it now.
    let Some(menu) = (unsafe { item.menu() }) else {
        return has_check(item);
    };
    menu.itemArray()
        .iter()
        .any(|line| has_check(&line) || line.state() != NSControlStateValueOff)
}

/// The places of a menu line on this version of macOS, as AppKit lays out
/// menus: read once, from the sizes of menus that are never shown.
#[derive(Clone, Copy)]
struct Metrics {
    /// The height of a line.
    row: f64,
    /// The space before what a line shows, and after the end of its title.
    edge: f64,
    /// The width of the column of check marks, in a menu that has one.
    marks: f64,
    /// The space between the picture of a line and its title.
    gap: f64,
    /// The radius of the corners of the selection.
    corner: f64,
}

thread_local! {
    static METRICS: OnceCell<Metrics> = const { OnceCell::new() };
}

fn metrics(mtm: MainThreadMarker) -> Metrics {
    METRICS.with(|metrics| *metrics.get_or_init(|| measure(mtm)))
}

/// A menu with no check mark and no picture has as much space before a
/// title as after it; the column of check marks makes it wider by its own
/// width, and a picture by its width and the space after it.
fn measure(mtm: MainThreadMarker) -> Metrics {
    const TITLE: &str = "MCP gateway";
    let mark = check_mark();
    let picture = NSImage::initWithSize(
        NSImage::alloc(),
        NSSize::new(super::LINE_PICTURE, super::LINE_PICTURE),
    );
    let size = |lines: usize, checked: bool, pictured: bool| {
        let menu = NSMenu::new(mtm);
        for _ in 0..lines {
            // As the lines of the menu are made: with their picture shown.
            let item = super::titled(mtm, TITLE);
            if checked {
                if let Some(mark) = &mark {
                    // SAFETY: an image, not nil.
                    unsafe { item.setOnStateImage(Some(mark)) };
                }
                item.setState(NSControlStateValueOn);
            }
            if pictured {
                item.setImage(Some(&picture));
            }
            menu.addItem(&item);
        }
        menu.size()
    };
    let one = size(1, false, false);
    let two = size(2, false, false);
    let checked = size(1, true, false);
    let pictured = size(1, false, true);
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
    let gap = pictured.width - one.width - super::LINE_PICTURE;
    Metrics {
        row: two.height - one.height,
        edge,
        marks: checked.width - one.width,
        // A menu that hides its pictures is no wider for one.
        gap: if gap > 0.0 { gap } else { PICTURE_GAP },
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
