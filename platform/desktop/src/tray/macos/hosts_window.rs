//! The hosts window, laid out as a list of System Settings: the hosts in
//! one rounded group, a hairline between two of them. A row has the sign
//! of its host, its name over its address, and on the right, for a host
//! this computer is signed in to, when it last used the sign-in and
//! "Revoke", which signs it out (the devices table of the Connect page,
//! from this side); then a trash button that removes it. A host connects and
//! disconnects from its line in the menu, not here. Under the group, where
//! a new host comes from on the left and "Done" on the right. With no host
//! the group says so. It draws [`HostsView`], which it reads again on the
//! timer of the item while it is open, and after each rename or removal.
//!
//! A name is a label until a click on it makes it a field: Return or a click elsewhere keeps the new name, Esc puts the old
//! one back, and the field is a label again. So the window opens with no
//! name in an edit, and an edit always ends.
//!
//! Everything that a pointer can rest on says so: the name and the two
//! buttons show a rounded backdrop under the pointer (the name also the
//! text cursor), and each part has a tip in words. The window draws the
//! tips itself ([`Hover`]), as it tracks the pointer itself: a tooltip of
//! the system shows only while the app is the active one, and the window
//! of a menu bar app is often looked at while another app is.
//!
//! One window, made once and kept: closing it only hides it. It lives on
//! the main thread, as all of AppKit; a rename and a removal run on a
//! worker, as the lines of the menu do.

use std::cell::{Cell, RefCell};
use std::sync::Arc;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, ProtocolObject, Sel};
use objc2::{
    AllocAnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, Message, define_class,
    msg_send, sel,
};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSBox, NSBoxType, NSButton, NSColor, NSControl,
    NSControlSize, NSControlTextEditingDelegate, NSCursor, NSEvent, NSEventType, NSFont, NSImage,
    NSImageSymbolConfiguration, NSImageView, NSLayoutAttribute, NSLayoutConstraintOrientation,
    NSLineBreakMode, NSResponder, NSStackView, NSStackViewGravity, NSStatusWindowLevel,
    NSTextAlignment, NSTextField, NSTextFieldDelegate, NSTextView, NSTitlePosition, NSTrackingArea,
    NSTrackingAreaOptions, NSUserInterfaceLayoutOrientation, NSView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{
    NSEdgeInsets, NSNotification, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSTimer,
};

use super::{Shared, line_picture, lock, to_front, work};
use crate::tray::actions;
use crate::tray::model::{self, Action, HostRow, HostsView, Icon};
use crate::tray::snapshot;

/// The width of the group of hosts, in points.
const WIDTH: f64 = 560.0;
/// The space around everything.
const MARGIN: f64 = 20.0;
/// The space inside a row of the group, on the sides and above and under.
const ROW_INSET_X: f64 = 14.0;
const ROW_INSET_Y: f64 = 11.0;
/// Where the names of the rows begin: after the inset, the sign and the
/// space after it.
const TEXT_LEFT: f64 = ROW_INSET_X + super::LINE_PICTURE + ROW_SPACING;
const ROW_SPACING: f64 = 10.0;
/// The corners of the group, as those of the panels of the upload window.
const CORNER: f64 = 8.0;
/// The backdrop under the pointer: how far it reaches past the name on the
/// left (the name moves right by as much, and the address with it, so the
/// texts stand where they would), past an icon on each side, and its
/// corners.
const NAME_PAD: f64 = 4.0;
const ICON_PAD: f64 = 4.0;
const HOVER_CORNER: f64 = 5.0;
/// No space in from any edge.
const NO_INSETS: NSEdgeInsets = NSEdgeInsets {
    top: 0.0,
    left: 0.0,
    bottom: 0.0,
    right: 0.0,
};
/// How long the pointer rests on a part before its tip shows, in seconds.
const TIP_DELAY: f64 = 0.5;
/// The space inside a tip, and between it and its part.
const TIP_PAD_X: f64 = 7.0;
const TIP_PAD_Y: f64 = 3.0;
const TIP_GAP: f64 = 4.0;

/// The window, once it was shown.
struct Open {
    shared: Arc<Shared>,
    window: Retained<NSWindow>,
    /// What it shows now. The tag of the name and the trash button of a
    /// row is the place of its host in `view.hosts`.
    view: Option<HostsView>,
    /// The name of each row, as `view.hosts`: its part and its field.
    names: Vec<(Retained<Hover>, Retained<NSTextField>)>,
    /// The last use of each row, as `view.hosts`: a label for a host this
    /// computer is signed in to. Its words change every minute and with
    /// each token, and are written in place, so that the window keeps its
    /// focus and its tip.
    last_used: Vec<Option<Retained<NSTextField>>>,
}

/// What [`content`] keeps of each row, as `view.hosts`: its name, and its
/// label of the last use.
#[derive(Default)]
struct Rows {
    names: Vec<(Retained<Hover>, Retained<NSTextField>)>,
    last_used: Vec<Option<Retained<NSTextField>>>,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
    /// The tag of the name that is being edited: the window is not laid
    /// out again until the edit ends, which would take the text from under
    /// the person.
    static EDITING: Cell<Option<isize>> = const { Cell::new(None) };
    /// The window of the tips, made once, and its text.
    static TIP: RefCell<Option<(Retained<NSWindow>, Retained<NSTextField>)>> =
        const { RefCell::new(None) };
    /// The part under the pointer whose tip shows when the timer fires.
    static WAITING: RefCell<Option<(Retained<Hover>, Retained<NSTimer>)>> =
        const { RefCell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: the buttons, the fields and the timer call it on
    //   the main thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayHostsTarget"]
    struct Target;

    impl Target {
        /// A click on "Done", or Esc.
        #[unsafe(method(done:))]
        fn done(&self, _sender: &NSButton) {
            done();
        }

        /// A click on the trash button of a row.
        #[unsafe(method(remove:))]
        fn remove(&self, sender: &NSButton) {
            remove(sender.tag());
        }

        /// A click on "Revoke" of a row.
        #[unsafe(method(revoke:))]
        fn revoke(&self, sender: &NSButton) {
            revoke(sender.tag());
        }

        /// The pointer rested on a part long enough: its tip shows.
        #[unsafe(method(tip:))]
        fn tip(&self, _timer: &NSTimer) {
            show_tip();
        }
    }

    unsafe impl NSObjectProtocol for Target {}

    unsafe impl NSControlTextEditingDelegate for Target {
        /// The edit ended: the field is a label again, and a new name
        /// renames the host.
        #[unsafe(method(controlTextDidEndEditing:))]
        fn ended(&self, notification: &NSNotification) {
            EDITING.set(None);
            if let Some(field) = field(notification) {
                field.setEditable(false);
                field.setSelectable(false);
                renamed(field.tag(), &field.stringValue().to_string());
            }
        }

        /// Return keeps the name, Esc puts the old one back: both end the
        /// edit here, so that Esc does not also press "Done".
        #[unsafe(method(control:textView:doCommandBySelector:))]
        fn command(&self, control: &NSControl, text: &NSTextView, command: Sel) -> Bool {
            if command == sel!(cancelOperation:) {
                cancel_edit(control.tag(), text);
            } else if command == sel!(insertNewline:) {
                end_edit();
            } else {
                return Bool::NO;
            }
            Bool::YES
        }
    }

    unsafe impl NSTextFieldDelegate for Target {}
);

/// What a part under the pointer does.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// It only has a tip: the sign, the address, "Done".
    Plain,
    /// The name of a host: a backdrop and the text cursor, and a click
    /// edits it.
    Name,
    /// The trash button: a backdrop, and the icon darkens.
    Icon,
}

/// What a [`Hover`] holds.
struct HoverParts {
    kind: Kind,
    /// The row of the part, for a name.
    tag: isize,
    /// The tip in words.
    tip: String,
    /// Whether a click does something now: no backdrop while it does not.
    enabled: bool,
    /// Under the content, shown while the pointer is on it.
    backdrop: Retained<NSBox>,
    content: Retained<NSView>,
}

define_class!(
    // SAFETY:
    // - `NSView` has no rules for its subclasses that this one breaks.
    // - `MainThreadOnly`: AppKit calls a view on the main thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayHostsHover"]
    #[ivars = HoverParts]
    struct Hover;

    impl Hover {
        /// The pointer is followed over the whole part, also while another
        /// app is the active one.
        #[unsafe(method(updateTrackingAreas))]
        fn update_tracking_areas(&self) {
            for area in self.trackingAreas().iter() {
                self.removeTrackingArea(&area);
            }
            let options = NSTrackingAreaOptions::MouseEnteredAndExited
                | NSTrackingAreaOptions::ActiveAlways
                | NSTrackingAreaOptions::InVisibleRect
                | NSTrackingAreaOptions::CursorUpdate;
            // SAFETY: the owner is this view; the view removes the area
            // here, and AppKit drops it with the view.
            let area = unsafe {
                NSTrackingArea::initWithRect_options_owner_userInfo(
                    NSTrackingArea::alloc(),
                    NSRect::ZERO,
                    options,
                    Some(self as &AnyObject),
                    None,
                )
            };
            self.addTrackingArea(&area);
            // SAFETY: `updateTrackingAreas` of `NSView` takes no arguments.
            let _: () = unsafe { msg_send![super(self), updateTrackingAreas] };
        }

        #[unsafe(method(mouseEntered:))]
        fn mouse_entered(&self, _event: &NSEvent) {
            self.hovered(true);
        }

        #[unsafe(method(mouseExited:))]
        fn mouse_exited(&self, _event: &NSEvent) {
            self.hovered(false);
        }

        /// Over a name that a click edits: the text cursor.
        #[unsafe(method(cursorUpdate:))]
        fn cursor_update(&self, event: &NSEvent) {
            if self.editable() {
                NSCursor::IBeamCursor().set();
            } else {
                // SAFETY: `cursorUpdate:` of `NSResponder` takes the event.
                let _: () = unsafe { msg_send![super(self), cursorUpdate: event] };
            }
        }

        /// A name that is not being edited takes the click itself: its
        /// label would take it and do nothing.
        #[unsafe(method(hitTest:))]
        fn hit_test(&self, point: NSPoint) -> *mut NSView {
            // SAFETY: `hitTest:` of `NSView` takes a point in the
            // coordinates of the superview.
            let hit: *mut NSView = unsafe { msg_send![super(self), hitTest: point] };
            if !hit.is_null() && self.editable() {
                return self as *const Self as *mut NSView;
            }
            hit
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            if self.editable() {
                hide_tip();
                start_edit(self.ivars().tag);
            } else {
                // SAFETY: `mouseDown:` of `NSView` takes the event.
                let _: () = unsafe { msg_send![super(self), mouseDown: event] };
            }
        }
    }
);

impl Hover {
    /// `content` with a tip, and for a name or an icon a backdrop under
    /// the pointer. `pad`: how far the backdrop reaches past the content.
    fn new(
        mtm: MainThreadMarker,
        content: &NSView,
        kind: Kind,
        (tag, enabled): (isize, bool),
        tip: &str,
        pad: NSEdgeInsets,
    ) -> Retained<Self> {
        let backdrop = NSBox::new(mtm);
        backdrop.setBoxType(NSBoxType::Custom);
        backdrop.setTitlePosition(NSTitlePosition::NoTitle);
        backdrop.setBorderWidth(0.0);
        backdrop.setCornerRadius(HOVER_CORNER);
        backdrop.setFillColor(&NSColor::labelColor().colorWithAlphaComponent(0.08));
        backdrop.setHidden(true);
        let this = Self::alloc(mtm).set_ivars(HoverParts {
            kind,
            tag,
            tip: tip.to_owned(),
            enabled,
            backdrop: Retained::clone(&backdrop),
            content: content.retain(),
        });
        // SAFETY: `initWithFrame:` of a view takes a rectangle.
        let this: Retained<Self> = unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] };
        this.setTranslatesAutoresizingMaskIntoConstraints(false);
        backdrop.setTranslatesAutoresizingMaskIntoConstraints(false);
        content.setTranslatesAutoresizingMaskIntoConstraints(false);
        this.addSubview(&backdrop);
        this.addSubview(content);
        pin(&backdrop, &this, NO_INSETS);
        pin(content, &this, pad);
        this
    }

    /// A name that a click edits now.
    fn editable(&self) -> bool {
        let parts = self.ivars();
        parts.kind == Kind::Name && parts.enabled && EDITING.get() != Some(parts.tag)
    }

    /// The pointer came onto the part, or left it.
    fn hovered(&self, inside: bool) {
        let parts = self.ivars();
        let lit = inside
            && match parts.kind {
                Kind::Plain => false,
                Kind::Name => self.editable(),
                Kind::Icon => parts.enabled,
            };
        parts.backdrop.setHidden(!lit);
        if parts.kind == Kind::Icon
            && let Some(button) = parts.content.downcast_ref::<NSButton>()
        {
            let colour = if lit {
                NSColor::labelColor()
            } else {
                NSColor::secondaryLabelColor()
            };
            button.setContentTintColor(Some(&colour));
        }
        if inside {
            wait_for_tip(self);
        } else {
            hide_tip();
        }
    }

    /// The backdrop goes, as when the pointer leaves: the part is being
    /// edited.
    fn rest(&self) {
        self.ivars().backdrop.setHidden(true);
    }
}

define_class!(
    // SAFETY:
    // - `NSView` has no rules for its subclasses that this one breaks.
    // - `MainThreadOnly`: AppKit calls a view on the main thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayHostsContent"]
    struct Content;

    impl Content {
        /// A click on nothing in the window ends the edit of a name, as a
        /// click on a page of the system does.
        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, _event: &NSEvent) {
            end_edit();
        }
    }
);

/// The target of the buttons and the delegate of the names, made once.
fn target(mtm: MainThreadMarker) -> Retained<Target> {
    TARGET.with_borrow_mut(|target| {
        Retained::clone(target.get_or_insert_with(|| {
            let this = Target::alloc(mtm).set_ivars(());
            // SAFETY: `init` of `NSObject` takes no arguments.
            unsafe { msg_send![super(this), init] }
        }))
    })
}

/// Shows the window with the hosts as they are now, or brings it to the
/// front.
pub(super) fn show(mtm: MainThreadMarker, shared: &Arc<Shared>) {
    let kept = OPEN.with_borrow(|open| open.as_ref().map(|open| Retained::clone(&open.window)));
    let window = match kept {
        Some(window) => window,
        None => {
            let style = NSWindowStyleMask::Titled
                | NSWindowStyleMask::Closable
                | NSWindowStyleMask::Miniaturizable;
            let frame = NSRect::new(
                NSPoint::new(0.0, 0.0),
                NSSize::new(WIDTH + 2.0 * MARGIN, 160.0),
            );
            // SAFETY: a window of a style, with a buffer; it is kept in
            // `OPEN` for the life of the process and not released when it
            // closes.
            let window = unsafe {
                let window = NSWindow::initWithContentRect_styleMask_backing_defer(
                    NSWindow::alloc(mtm),
                    frame,
                    style,
                    NSBackingStoreType::Buffered,
                    false,
                );
                window.setReleasedWhenClosed(false);
                window
            };
            window.setTitle(&NSString::from_str(model::HOSTS_TITLE));
            OPEN.with_borrow_mut(|open| {
                *open = Some(Open {
                    shared: Arc::clone(shared),
                    window: Retained::clone(&window),
                    view: None,
                    names: Vec::new(),
                    last_used: Vec::new(),
                });
            });
            window
        }
    };
    let hidden = !window.isVisible();
    render(mtm, true);
    if hidden {
        window.center();
    }
    to_front(mtm);
    window.makeKeyAndOrderFront(None);
    // Nothing has the keyboard: no name opens in an edit.
    window.makeFirstResponder(None);
    // Open, it holds the start again after an update; [`refresh`] lets go
    // once it is closed.
    shared.runs.window_shown(true);
}

/// The hosts may have changed: the window, while it is open, shows them.
/// On the timer of the item: it also notes whether the window is open, in
/// the Dock too, which holds the start again after an update. Closing only
/// hides it, so its visibility is the state.
pub(super) fn refresh(mtm: MainThreadMarker) {
    OPEN.with_borrow(|open| {
        if let Some(open) = open {
            let shown = open.window.isVisible() || open.window.isMiniaturized();
            open.shared.runs.window_shown(shown);
        }
    });
    render(mtm, false);
}

/// Lays the window out again from the hosts, when they changed. `shown`:
/// it is about to show, so it is drawn even while hidden. The window keeps
/// its top edge where it is. Not while a name is being edited.
fn render(mtm: MainThreadMarker, shown: bool) {
    if EDITING.get().is_some() {
        return;
    }
    let Some((shared, window, before)) = OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        Some((
            Arc::clone(&open.shared),
            Retained::clone(&open.window),
            open.view.clone(),
        ))
    }) else {
        return;
    };
    if !shown && !window.isVisible() {
        return;
    }
    let check = lock(&shared.check).clone();
    let view = snapshot::hosts(&shared.home, check.as_ref(), &shared.runs);
    if before.as_ref() == Some(&view) {
        return;
    }
    // Only the words of a last use changed: they are written in place.
    if before
        .as_ref()
        .is_some_and(|before| before.same_but_last_used_words(&view))
    {
        OPEN.with_borrow_mut(|open| {
            if let Some(open) = open {
                for (label, host) in open.last_used.iter().zip(&view.hosts) {
                    if let (Some(label), Some(words)) = (label, &host.last_used) {
                        label.setStringValue(&NSString::from_str(words));
                    }
                }
                open.view = Some(view);
            }
        });
        return;
    }
    // The parts under the pointer go: so does a tip of one of them.
    hide_tip();
    let mut rows = Rows::default();
    let content = content(mtm, &view, &mut rows);
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.view = Some(view);
            open.names = rows.names;
            open.last_used = rows.last_used;
        }
    });
    let mut size = content.fittingSize();
    // Never narrower than a row with the margin on each side: the fitting
    // size alone can leave out the margin on the right, and "Done" then
    // touches the edge of the window.
    size.width = size.width.max(WIDTH + 2.0 * MARGIN);
    window.setContentView(Some(&content));
    window.makeFirstResponder(None);
    let before = window.frame();
    let mut frame = window.frameRectForContentRect(NSRect::new(NSPoint::new(0.0, 0.0), size));
    frame.origin.x = before.origin.x;
    frame.origin.y = before.origin.y + before.size.height - frame.size.height;
    window.setFrame_display(frame, true);
}

/// The note when the hosts cannot be read, the group of hosts, then the
/// footer, on a view that ends an edit when it is clicked. `rows` takes
/// the name and the label of the last use of each row.
fn content(mtm: MainThreadMarker, view: &HostsView, rows: &mut Rows) -> Retained<NSView> {
    let stack = vertical(mtm, 16.0);
    stack.setEdgeInsets(NSEdgeInsets {
        top: MARGIN,
        left: MARGIN,
        bottom: MARGIN,
        right: MARGIN,
    });
    match &view.note {
        Some(_) if view.empty => stack.addArrangedSubview(&group(mtm, &[empty_state(mtm)])),
        Some(note) => stack.addArrangedSubview(&problem(mtm, note)),
        None => {
            let lines: Vec<Retained<NSView>> = view
                .hosts
                .iter()
                .enumerate()
                .map(|(index, host)| host_row(mtm, host, (index as isize, view.busy), rows))
                .collect();
            stack.addArrangedSubview(&group(mtm, &lines));
        }
    }
    stack.addArrangedSubview(&footer(mtm, !view.empty));
    let this = Content::alloc(mtm).set_ivars(());
    // SAFETY: `initWithFrame:` of a view takes a rectangle.
    let root: Retained<Content> = unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] };
    stack.setTranslatesAutoresizingMaskIntoConstraints(false);
    root.addSubview(&stack);
    pin(&stack, &root, NO_INSETS);
    Retained::into_super(root)
}

/// The rounded group of the rows, a hairline between two of them.
fn group(mtm: MainThreadMarker, rows: &[Retained<NSView>]) -> Retained<NSView> {
    let backdrop = NSBox::new(mtm);
    backdrop.setBoxType(NSBoxType::Custom);
    backdrop.setTitlePosition(NSTitlePosition::NoTitle);
    backdrop.setCornerRadius(CORNER);
    backdrop.setFillColor(&NSColor::labelColor().colorWithAlphaComponent(0.05));
    backdrop.setBorderColor(&NSColor::separatorColor());
    backdrop.setBorderWidth(0.5);
    backdrop.setContentViewMargins(NSSize::new(0.0, 0.0));
    let stack = vertical(mtm, 0.0);
    for (index, row) in rows.iter().enumerate() {
        if index > 0 {
            stack.addArrangedSubview(&hairline(mtm));
        }
        stack.addArrangedSubview(row);
    }
    // The box is the backdrop of the rows, under them, as large as they.
    let group = NSView::new(mtm);
    for view in [Retained::into_super(backdrop), Retained::into_super(stack)] {
        view.setTranslatesAutoresizingMaskIntoConstraints(false);
        group.addSubview(&view);
        pin(&view, &group, NO_INSETS);
    }
    group.setTranslatesAutoresizingMaskIntoConstraints(false);
    group
        .widthAnchor()
        .constraintEqualToConstant(WIDTH)
        .setActive(true);
    group
}

/// A line from the left edge of the names to the right edge of the
/// group, as between the rows of a list of the system.
fn hairline(mtm: MainThreadMarker) -> Retained<NSView> {
    // A box filled with the colour of separators, one point high.
    let line = NSBox::new(mtm);
    line.setBoxType(NSBoxType::Custom);
    line.setTitlePosition(NSTitlePosition::NoTitle);
    line.setBorderWidth(0.0);
    line.setFillColor(&NSColor::separatorColor());
    line.setTranslatesAutoresizingMaskIntoConstraints(false);
    let holder = NSView::new(mtm);
    holder.setTranslatesAutoresizingMaskIntoConstraints(false);
    holder.addSubview(&line);
    for constraint in [
        holder.widthAnchor().constraintEqualToConstant(WIDTH),
        holder.heightAnchor().constraintEqualToConstant(1.0),
        line.leadingAnchor()
            .constraintEqualToAnchor_constant(&holder.leadingAnchor(), TEXT_LEFT),
        line.trailingAnchor()
            .constraintEqualToAnchor(&holder.trailingAnchor()),
        line.topAnchor()
            .constraintEqualToAnchor(&holder.topAnchor()),
        line.bottomAnchor()
            .constraintEqualToAnchor(&holder.bottomAnchor()),
    ] {
        constraint.setActive(true);
    }
    holder
}

/// The row of the host at `index`: its sign, its name over its address,
/// and on the right when the sign-in was last used, "Revoke" and the trash
/// button. While a run is in work (`busy`) the name cannot be edited and
/// the buttons do nothing.
fn host_row(
    mtm: MainThreadMarker,
    host: &HostRow,
    (index, busy): (isize, bool),
    rows: &mut Rows,
) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(ROW_SPACING);
    row.setEdgeInsets(NSEdgeInsets {
        top: ROW_INSET_Y,
        left: ROW_INSET_X,
        bottom: ROW_INSET_Y,
        right: ROW_INSET_X - ICON_PAD,
    });
    if let Some(picture) = line_picture(Icon::sign(host.sign)) {
        let picture = NSImageView::imageViewWithImage(&picture, mtm);
        let sign = Hover::new(
            mtm,
            &picture,
            Kind::Plain,
            (index, true),
            host.state,
            NO_INSETS,
        );
        row.addView_inGravity(&sign, NSStackViewGravity::Leading);
        // The backdrop of the name reaches left of its text by as much.
        row.setCustomSpacing_afterView(ROW_SPACING - NAME_PAD, &sign);
    }
    let field = name_field(mtm, host, index);
    let tip = if busy {
        "Can't rename while a connection is changing"
    } else {
        "Click to rename"
    };
    let name = Hover::new(
        mtm,
        &field,
        Kind::Name,
        (index, !busy),
        tip,
        NSEdgeInsets {
            top: 1.0,
            left: NAME_PAD,
            bottom: 1.0,
            right: NAME_PAD,
        },
    );
    rows.names.push((Retained::clone(&name), field));
    let address = label(
        mtm,
        &host.address,
        &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
        Some(&NSColor::secondaryLabelColor()),
    );
    address.setLineBreakMode(NSLineBreakMode::ByTruncatingMiddle);
    let address = Hover::new(
        mtm,
        &address,
        Kind::Plain,
        (index, true),
        &host.address,
        NSEdgeInsets {
            left: NAME_PAD,
            ..NO_INSETS
        },
    );
    let texts = vertical(mtm, 1.0);
    texts.addArrangedSubview(&name);
    texts.addArrangedSubview(&address);
    // The texts give way to the button: a long address shortens in its
    // middle, a long name at its end.
    for view in [&*name, &*address] {
        view.setContentCompressionResistancePriority_forOrientation(
            1.0,
            NSLayoutConstraintOrientation::Horizontal,
        );
    }
    texts.setContentCompressionResistancePriority_forOrientation(
        1.0,
        NSLayoutConstraintOrientation::Horizontal,
    );
    row.addView_inGravity(&texts, NSStackViewGravity::Leading);
    let last_used = host.last_used.as_ref().map(|words| {
        label(
            mtm,
            words,
            &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
            Some(&NSColor::secondaryLabelColor()),
        )
    });
    if let Some(last_used) = &last_used {
        row.addView_inGravity(last_used, NSStackViewGravity::Trailing);
    }
    rows.last_used.push(last_used);
    if host.revoke.is_some() {
        row.addView_inGravity(
            &revoke_button(mtm, host, (index, !busy)),
            NSStackViewGravity::Trailing,
        );
    }
    let remove = icon_button(
        mtm,
        ("trash", sel!(remove:)),
        (index, !busy),
        &format!("Remove {}", host.shown),
    );
    row.addView_inGravity(&remove, NSStackViewGravity::Trailing);
    full_width(&row, WIDTH);
    Retained::into_super(row)
}

/// The name of a host: a label, which [`start_edit`] makes a field.
fn name_field(mtm: MainThreadMarker, host: &HostRow, index: isize) -> Retained<NSTextField> {
    let field = NSTextField::textFieldWithString(&NSString::from_str(&host.shown), mtm);
    field.setFont(Some(&NSFont::systemFontOfSize_weight(
        NSFont::systemFontSize(),
        MEDIUM,
    )));
    field.setBordered(false);
    field.setBezeled(false);
    field.setDrawsBackground(false);
    field.setEditable(false);
    field.setSelectable(false);
    field.setUsesSingleLineMode(true);
    field.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
    field.setTag(index);
    let target = target(mtm);
    // SAFETY: the target lives for the life of the process, longer than
    // the field, which only keeps a weak reference to it.
    unsafe { field.setDelegate(Some(ProtocolObject::from_ref(&*target))) };
    field
}

/// "Revoke" of the host at `index`: a small push button, as the outline
/// button of the devices table of the Connect page.
fn revoke_button(
    mtm: MainThreadMarker,
    host: &HostRow,
    (index, enabled): (isize, bool),
) -> Retained<Hover> {
    let target = target(mtm);
    // SAFETY: `revoke:` is a method of the target that takes the button; a
    // thread-local keeps the target for the life of the process.
    let button = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str(model::REVOKE),
            Some(&target),
            Some(sel!(revoke:)),
            mtm,
        )
    };
    button.setControlSize(NSControlSize::Small);
    button.setFont(Some(&NSFont::systemFontOfSize(
        NSFont::smallSystemFontSize(),
    )));
    button.setTag(index);
    button.setEnabled(enabled);
    let tip = if enabled {
        format!("Sign this computer out of {}", host.shown)
    } else {
        "Can't revoke while a connection is changing".to_owned()
    };
    Hover::new(mtm, &button, Kind::Plain, (index, enabled), &tip, NO_INSETS)
}

/// A borderless icon of the system, `symbol_name`, whose click sends
/// `action` with the row `index`, with `tip` under the pointer.
fn icon_button(
    mtm: MainThreadMarker,
    (symbol_name, action): (&str, Sel),
    (index, enabled): (isize, bool),
    tip: &str,
) -> Retained<Hover> {
    let target = target(mtm);
    // SAFETY: the action is a method of the target that takes the button;
    // a thread-local keeps the target for the life of the process.
    let control = unsafe {
        match symbol(symbol_name, 13.0, tip) {
            Some(image) => {
                NSButton::buttonWithImage_target_action(&image, Some(&target), Some(action), mtm)
            }
            None => NSButton::buttonWithTitle_target_action(
                &NSString::from_str(tip),
                Some(&target),
                Some(action),
                mtm,
            ),
        }
    };
    control.setBordered(false);
    control.setContentTintColor(Some(&NSColor::secondaryLabelColor()));
    control.setTag(index);
    control.setEnabled(enabled);
    for dimension in [control.widthAnchor(), control.heightAnchor()] {
        dimension.constraintEqualToConstant(18.0).setActive(true);
    }
    Hover::new(
        mtm,
        &control,
        Kind::Icon,
        (index, enabled),
        tip,
        NSEdgeInsets {
            top: ICON_PAD,
            left: ICON_PAD,
            bottom: ICON_PAD,
            right: ICON_PAD,
        },
    )
}

/// The group when there is no host: what to do, under a picture of a
/// server.
fn empty_state(mtm: MainThreadMarker) -> Retained<NSView> {
    let stack = vertical(mtm, 6.0);
    stack.setAlignment(NSLayoutAttribute::CenterX);
    stack.setEdgeInsets(NSEdgeInsets {
        top: 28.0,
        left: 32.0,
        bottom: 28.0,
        right: 32.0,
    });
    if let Some(picture) = symbol("server.rack", 28.0, model::NO_HOSTS) {
        let picture = NSImageView::imageViewWithImage(&picture, mtm);
        picture.setContentTintColor(Some(&NSColor::tertiaryLabelColor()));
        stack.addArrangedSubview(&picture);
        stack.setCustomSpacing_afterView(10.0, &picture);
    }
    let title = label(
        mtm,
        model::NO_HOSTS,
        &NSFont::systemFontOfSize_weight(NSFont::systemFontSize() + 1.0, SEMIBOLD),
        None,
    );
    stack.addArrangedSubview(&title);
    let hint = NSTextField::wrappingLabelWithString(&NSString::from_str(model::NO_HOSTS_HINT), mtm);
    hint.setFont(Some(&NSFont::systemFontOfSize(
        NSFont::smallSystemFontSize(),
    )));
    hint.setTextColor(Some(&NSColor::secondaryLabelColor()));
    hint.setAlignment(NSTextAlignment::Center);
    hint.setPreferredMaxLayoutWidth(WIDTH - 2.0 * 64.0);
    stack.addArrangedSubview(&hint);
    full_width(&stack, WIDTH);
    Retained::into_super(stack)
}

/// The hosts cannot be read: a warning sign and why.
fn problem(mtm: MainThreadMarker, note: &str) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setAlignment(NSLayoutAttribute::Top);
    row.setSpacing(10.0);
    if let Some(picture) = symbol("exclamationmark.triangle.fill", 15.0, "Warning") {
        let picture = NSImageView::imageViewWithImage(&picture, mtm);
        picture.setContentTintColor(Some(&NSColor::systemOrangeColor()));
        row.addView_inGravity(&picture, NSStackViewGravity::Leading);
    }
    let text = NSTextField::wrappingLabelWithString(&NSString::from_str(note), mtm);
    text.setFont(Some(&system_font()));
    text.setSelectable(true);
    text.setPreferredMaxLayoutWidth(WIDTH - 30.0);
    row.addView_inGravity(&text, NSStackViewGravity::Leading);
    full_width(&row, WIDTH);
    Retained::into_super(row)
}

/// Where a new host comes from on the left (`note`: the empty group does
/// not say it already), "Done" on the right: Esc presses it.
fn footer(mtm: MainThreadMarker, note: bool) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(12.0);
    if note {
        let note = label(
            mtm,
            model::NEW_HOST_NOTE,
            &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
            Some(&NSColor::secondaryLabelColor()),
        );
        row.addView_inGravity(&note, NSStackViewGravity::Leading);
    }
    let target = target(mtm);
    // SAFETY: `done:` is a method of the target that takes the button; a
    // thread-local keeps the target for the life of the process.
    let done = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str("Done"),
            Some(&target),
            Some(sel!(done:)),
            mtm,
        )
    };
    done.setKeyEquivalent(&NSString::from_str("\u{1b}"));
    done.setControlSize(NSControlSize::Large);
    done.widthAnchor()
        .constraintGreaterThanOrEqualToConstant(80.0)
        .setActive(true);
    let done = Hover::new(
        mtm,
        &done,
        Kind::Plain,
        (0, true),
        "Close this window (Esc)",
        NO_INSETS,
    );
    row.addView_inGravity(&done, NSStackViewGravity::Trailing);
    full_width(&row, WIDTH);
    Retained::into_super(row)
}

/// The weights of the system font: medium for the name of a host,
/// semibold for the title of the empty group.
const MEDIUM: f64 = 0.23;
const SEMIBOLD: f64 = 0.3;

fn system_font() -> Retained<NSFont> {
    NSFont::systemFontOfSize(NSFont::systemFontSize())
}

/// A stack of views one under the other, at their left edge.
fn vertical(mtm: MainThreadMarker, spacing: f64) -> Retained<NSStackView> {
    let stack = NSStackView::new(mtm);
    stack.setOrientation(NSUserInterfaceLayoutOrientation::Vertical);
    stack.setAlignment(NSLayoutAttribute::Leading);
    stack.setSpacing(spacing);
    stack
}

/// A label of one line.
fn label(
    mtm: MainThreadMarker,
    text: &str,
    font: &NSFont,
    colour: Option<&NSColor>,
) -> Retained<NSTextField> {
    let field = NSTextField::labelWithString(&NSString::from_str(text), mtm);
    field.setFont(Some(font));
    if let Some(colour) = colour {
        field.setTextColor(Some(colour));
    }
    field
}

/// A symbol of the system at `points`, or none on a system without it.
fn symbol(name: &str, points: f64, description: &str) -> Option<Retained<NSImage>> {
    let image = NSImage::imageWithSystemSymbolName_accessibilityDescription(
        &NSString::from_str(name),
        Some(&NSString::from_str(description)),
    )?;
    let size = NSImageSymbolConfiguration::configurationWithPointSize_weight(points, 0.0);
    image.imageWithSymbolConfiguration(&size).or(Some(image))
}

/// A row as wide as `width`: what it has on the right stands at the right
/// edge.
fn full_width(row: &NSStackView, width: f64) {
    row.setTranslatesAutoresizingMaskIntoConstraints(false);
    row.widthAnchor()
        .constraintEqualToConstant(width)
        .setActive(true);
    row.setContentHuggingPriority_forOrientation(1.0, NSLayoutConstraintOrientation::Horizontal);
}

/// `view` covers `holder`, `inset` in from each edge.
fn pin(view: &NSView, holder: &NSView, inset: NSEdgeInsets) {
    for constraint in [
        view.leadingAnchor()
            .constraintEqualToAnchor_constant(&holder.leadingAnchor(), inset.left),
        holder
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&view.trailingAnchor(), inset.right),
        view.topAnchor()
            .constraintEqualToAnchor_constant(&holder.topAnchor(), inset.top),
        holder
            .bottomAnchor()
            .constraintEqualToAnchor_constant(&view.bottomAnchor(), inset.bottom),
    ] {
        constraint.setActive(true);
    }
}

/// The pointer rests on `part`: its tip shows after [`TIP_DELAY`], unless
/// the pointer leaves first.
fn wait_for_tip(part: &Hover) {
    hide_tip();
    let mtm = MainThreadMarker::from(part);
    let target = target(mtm);
    // SAFETY: `tip:` is a method of the target that takes the timer; a
    // thread-local keeps the target for the life of the process.
    let timer = unsafe {
        NSTimer::scheduledTimerWithTimeInterval_target_selector_userInfo_repeats(
            TIP_DELAY,
            &target,
            sel!(tip:),
            None,
            false,
        )
    };
    WAITING.with_borrow_mut(|waiting| *waiting = Some((part.retain(), timer)));
}

/// Shows the tip of the part that the pointer rests on, under it.
fn show_tip() {
    let Some((part, _)) = WAITING.with_borrow_mut(Option::take) else {
        return;
    };
    let Some(window) = part.window() else {
        return;
    };
    let mtm = MainThreadMarker::from(&*part);
    let (tip, text) = TIP.with_borrow_mut(|tip| {
        let (window, text) = tip.get_or_insert_with(|| tip_window(mtm));
        (Retained::clone(window), Retained::clone(text))
    });
    text.setStringValue(&NSString::from_str(&part.ivars().tip));
    text.sizeToFit();
    let size = text.frame().size;
    let width = size.width + 2.0 * TIP_PAD_X;
    let height = size.height + 2.0 * TIP_PAD_Y;
    text.setFrameOrigin(NSPoint::new(TIP_PAD_X, TIP_PAD_Y));
    let on_screen = window.convertRectToScreen(part.convertRect_toView(part.bounds(), None));
    let mut origin = NSPoint::new(on_screen.origin.x, on_screen.origin.y - TIP_GAP - height);
    // Within the screen: above the part when there is no room under it.
    if let Some(screen) = window.screen() {
        let room = screen.visibleFrame();
        let right = room.origin.x + room.size.width;
        origin.x = origin.x.min(right - width).max(room.origin.x);
        if origin.y < room.origin.y {
            origin.y = on_screen.origin.y + on_screen.size.height + TIP_GAP;
        }
    }
    tip.setFrame_display(NSRect::new(origin, NSSize::new(width, height)), true);
    tip.orderFrontRegardless();
}

/// The tip goes, and the one that was to show does not.
fn hide_tip() {
    if let Some((_, timer)) = WAITING.with_borrow_mut(Option::take) {
        timer.invalidate();
    }
    TIP.with_borrow(|tip| {
        if let Some((window, _)) = tip {
            window.orderOut(None);
        }
    });
}

/// The window of the tips: no frame, over other windows, and the pointer
/// goes through it.
fn tip_window(mtm: MainThreadMarker) -> (Retained<NSWindow>, Retained<NSTextField>) {
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(10.0, 10.0));
    // SAFETY: a window with no frame, with a buffer; a thread-local keeps
    // it for the life of the process and it is not released when it
    // closes.
    let window = unsafe {
        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            frame,
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setReleasedWhenClosed(false);
        window
    };
    window.setOpaque(false);
    window.setBackgroundColor(Some(&NSColor::clearColor()));
    window.setHasShadow(true);
    window.setIgnoresMouseEvents(true);
    window.setLevel(NSStatusWindowLevel);
    let backdrop = NSBox::new(mtm);
    backdrop.setBoxType(NSBoxType::Custom);
    backdrop.setTitlePosition(NSTitlePosition::NoTitle);
    backdrop.setCornerRadius(HOVER_CORNER);
    backdrop.setFillColor(&NSColor::windowBackgroundColor());
    backdrop.setBorderColor(&NSColor::separatorColor());
    backdrop.setBorderWidth(0.5);
    backdrop.setTranslatesAutoresizingMaskIntoConstraints(false);
    let text = label(
        mtm,
        "",
        &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
        None,
    );
    let content = NSView::new(mtm);
    content.addSubview(&backdrop);
    pin(&backdrop, &content, NO_INSETS);
    content.addSubview(&text);
    window.setContentView(Some(&content));
    (window, text)
}

/// The host of the row with the tag `tag`, as the window shows it.
fn host(tag: isize) -> Option<HostRow> {
    OPEN.with_borrow(|open| {
        let view = open.as_ref()?.view.as_ref()?;
        view.hosts.get(usize::try_from(tag).ok()?).cloned()
    })
}

/// The window, and what its actions run with.
fn open() -> Option<(Arc<Shared>, Retained<NSWindow>)> {
    OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        Some((Arc::clone(&open.shared), Retained::clone(&open.window)))
    })
}

/// The name field that a notification of an edit is about.
fn field(notification: &NSNotification) -> Option<Retained<NSTextField>> {
    notification.object()?.downcast::<NSTextField>().ok()
}

/// The name of the row with the tag `tag` becomes a field with the
/// keyboard, its text selected. A name being edited ends first.
fn start_edit(tag: isize) {
    let Some((part, field, window)) = OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        let (part, field) = open.names.get(usize::try_from(tag).ok()?)?;
        Some((
            Retained::clone(part),
            Retained::clone(field),
            Retained::clone(&open.window),
        ))
    }) else {
        return;
    };
    if EDITING.get() == Some(tag) {
        return;
    }
    hide_tip();
    part.rest();
    field.setEditable(true);
    field.setSelectable(true);
    window.makeKeyAndOrderFront(None);
    window.makeFirstResponder(Some(&field));
    // The edit counts from here, not from the first key that the person
    // presses: the window is not laid out again from under the field.
    EDITING.set(Some(tag));
}

/// Ends the edit of a name: the field lets go of the keyboard, and its
/// delegate hears of the end.
fn end_edit() {
    if let Some((_, window)) = open() {
        window.makeFirstResponder(None);
    }
}

/// Ends the edit of the name with the tag `tag` with the name of before
/// in `text`, the editor of the field: nothing is renamed.
fn cancel_edit(tag: isize, text: &NSTextView) {
    if let Some(host) = host(tag) {
        text.setString(&NSString::from_str(&host.shown));
    }
    end_edit();
}

/// The edit of the name of the host with the tag `tag` ended on `typed`:
/// a new name renames it. The window is drawn again when the rename ends,
/// with the new name, or the old one when the name was refused.
fn renamed(tag: isize, typed: &str) {
    let Some(host) = host(tag) else {
        return;
    };
    let Action::RenameContext { name } = host.rename else {
        return;
    };
    if typed.trim() == host.shown {
        return;
    }
    let Some((shared, _)) = open() else {
        return;
    };
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.view = None;
        }
    });
    let typed = typed.to_owned();
    work(&shared, move |seams| {
        actions::rename_to(&name, &typed, seams)
    });
}

/// A click on the trash button of the host with the tag `tag`.
fn remove(tag: isize) {
    hide_tip();
    let (Some(host), Some((shared, _))) = (host(tag), open()) else {
        return;
    };
    work(&shared, move |seams| actions::perform(&host.remove, seams));
}

/// A click on "Revoke" of the host with the tag `tag`: this computer
/// signs out of it, and the row loses its last use and its "Revoke".
fn revoke(tag: isize) {
    hide_tip();
    let (Some(host), Some((shared, _))) = (host(tag), open()) else {
        return;
    };
    let Some(action) = host.revoke else {
        return;
    };
    work(&shared, move |seams| actions::perform(&action, seams));
}

/// "Done": the window hides. Esc while a name is edited only ends the
/// edit, with the old name; a click keeps the new one, then hides it.
fn done() {
    let Some((_, window)) = open() else {
        return;
    };
    if let Some(tag) = EDITING.get() {
        let mtm = MainThreadMarker::from(&*window);
        let key = NSApplication::sharedApplication(mtm)
            .currentEvent()
            .is_some_and(|event| event.r#type() == NSEventType::KeyDown);
        let editor = window
            .firstResponder()
            .and_then(|responder| responder.downcast::<NSTextView>().ok());
        match editor {
            Some(text) if key => return cancel_edit(tag, &text),
            _ => end_edit(),
        }
    }
    hide_tip();
    window.close();
}
