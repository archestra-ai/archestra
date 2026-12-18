//! The hosts window: one row for each host with its sign, its name over
//! its address, its state, and "Connect" or "Disconnect", "Rename" and
//! "Remove"; then "Add from profile" and "Close". It draws
//! [`HostsView`], which it reads again on the timer of the item while it
//! is open, and after each run that one of its buttons started.
//!
//! One window, made once and kept: closing it only hides it. It lives on
//! the main thread, as all of AppKit; its buttons run their actions on a
//! worker, as the lines of the menu do.

use std::cell::RefCell;
use std::sync::Arc;

use objc2::rc::Retained;
use objc2::runtime::NSObject;
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSBackingStoreType, NSButton, NSColor, NSFont, NSImageView, NSLayoutAttribute,
    NSLayoutConstraintOrientation, NSStackView, NSStackViewGravity, NSTextField,
    NSUserInterfaceLayoutOrientation, NSView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{NSEdgeInsets, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString};

use super::{Shared, line_picture, lock, to_front, work};
use crate::tray::actions;
use crate::tray::model::{self, Action, HostRow, HostsView, Icon};
use crate::tray::snapshot;

/// The width of the rows, in points.
const WIDTH: f64 = 520.0;
/// The space around them.
const MARGIN: f64 = 20.0;
/// The tag of "Close". The tag of any other button is its place in
/// [`Open::actions`].
const CLOSE: isize = -1;

/// The window, once it was shown.
struct Open {
    shared: Arc<Shared>,
    window: Retained<NSWindow>,
    /// What it shows now.
    view: Option<HostsView>,
    /// The actions of its buttons, by their tags.
    actions: Vec<Action>,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: the buttons call it on the main thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayHostsTarget"]
    struct Target;

    impl Target {
        /// A click on a button.
        #[unsafe(method(pressed:))]
        fn pressed(&self, sender: &NSButton) {
            pressed(sender.tag());
        }
    }

    unsafe impl NSObjectProtocol for Target {}
);

/// The target of the buttons, made once.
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
                    actions: Vec::new(),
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
/// its top edge where it is.
fn render(mtm: MainThreadMarker, shown: bool) {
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
    let mut actions = Vec::new();
    let content = content(mtm, &view, &mut actions);
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.view = Some(view);
            open.actions = actions;
        }
    });
    let mut size = content.fittingSize();
    // Never narrower than a row with the margin on each side: the fitting
    // size alone can leave out the margin on the right, and "Close" then
    // touches the edge of the window.
    size.width = size.width.max(WIDTH + 2.0 * MARGIN);
    window.setContentView(Some(&content));
    let before = window.frame();
    let mut frame = window.frameRectForContentRect(NSRect::new(NSPoint::new(0.0, 0.0), size));
    frame.origin.x = before.origin.x;
    frame.origin.y = before.origin.y + before.size.height - frame.size.height;
    window.setFrame_display(frame, true);
}

/// The rows, one under the other, then the buttons of the window.
fn content(mtm: MainThreadMarker, view: &HostsView, actions: &mut Vec<Action>) -> Retained<NSView> {
    let stack = NSStackView::new(mtm);
    stack.setOrientation(NSUserInterfaceLayoutOrientation::Vertical);
    stack.setAlignment(NSLayoutAttribute::Leading);
    stack.setSpacing(14.0);
    stack.setEdgeInsets(NSEdgeInsets {
        top: MARGIN,
        left: MARGIN,
        bottom: MARGIN,
        right: MARGIN,
    });
    if let Some(note) = &view.note {
        let note = NSTextField::wrappingLabelWithString(&NSString::from_str(note), mtm);
        note.setFont(Some(&system_font()));
        note.setPreferredMaxLayoutWidth(WIDTH);
        stack.addArrangedSubview(&note);
    }
    for host in &view.hosts {
        stack.addArrangedSubview(&host_row(mtm, host, view.busy, actions));
    }
    if let Some(last) = stack.arrangedSubviews().lastObject() {
        stack.setCustomSpacing_afterView(20.0, &last);
    }
    stack.addArrangedSubview(&footer(mtm, view.busy, actions));
    Retained::into_super(stack)
}

fn system_font() -> Retained<NSFont> {
    NSFont::systemFontOfSize(NSFont::systemFontSize())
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

/// A button whose click runs `action` (`None`: "Close").
fn button(
    mtm: MainThreadMarker,
    title: &str,
    action: Option<&Action>,
    enabled: bool,
    actions: &mut Vec<Action>,
) -> Retained<NSButton> {
    let target = target(mtm);
    // SAFETY: `pressed:` is a method of the target that takes the button;
    // a thread-local keeps the target for the life of the process.
    let control = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str(title),
            Some(&target),
            Some(sel!(pressed:)),
            mtm,
        )
    };
    match action {
        Some(action) => {
            control.setTag(actions.len() as isize);
            actions.push(action.clone());
            control.setEnabled(enabled);
        }
        None => control.setTag(CLOSE),
    }
    control
}

/// The row of a host: its sign, its name over its address, and on the
/// right its state and its buttons. While a run is in work its buttons do
/// nothing.
fn host_row(
    mtm: MainThreadMarker,
    host: &HostRow,
    busy: bool,
    actions: &mut Vec<Action>,
) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(8.0);
    if let Some(picture) = line_picture(Icon::sign(host.sign)) {
        let picture = NSImageView::imageViewWithImage(&picture, mtm);
        row.addView_inGravity(&picture, NSStackViewGravity::Leading);
    }
    let name = label(mtm, &host.shown, &system_font(), None);
    let address = label(
        mtm,
        &host.address,
        &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
        Some(&NSColor::secondaryLabelColor()),
    );
    address.setSelectable(true);
    let names = NSStackView::new(mtm);
    names.setOrientation(NSUserInterfaceLayoutOrientation::Vertical);
    names.setAlignment(NSLayoutAttribute::Leading);
    names.setSpacing(2.0);
    names.addArrangedSubview(&name);
    names.addArrangedSubview(&address);
    row.addView_inGravity(&names, NSStackViewGravity::Leading);
    let state = label(
        mtm,
        host.state,
        &system_font(),
        Some(&NSColor::secondaryLabelColor()),
    );
    row.addView_inGravity(&state, NSStackViewGravity::Trailing);
    row.setCustomSpacing_afterView(12.0, &state);
    let (toggle, toggle_action) = &host.toggle;
    for (title, action) in [
        (*toggle, toggle_action),
        ("Rename", &host.rename),
        ("Remove", &host.remove),
    ] {
        let control = button(mtm, title, Some(action), !busy, actions);
        row.addView_inGravity(&control, NSStackViewGravity::Trailing);
    }
    full_width(&row);
    Retained::into_super(row)
}

/// "Add from profile" on the left, "Close" on the right: Esc presses it.
fn footer(mtm: MainThreadMarker, busy: bool, actions: &mut Vec<Action>) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(12.0);
    let add = button(
        mtm,
        model::ADD_FROM_PROFILE,
        Some(&Action::AddContext),
        !busy,
        actions,
    );
    if let Some(help) = model::help(&Action::AddContext) {
        add.setToolTip(Some(&NSString::from_str(&help)));
    }
    row.addView_inGravity(&add, NSStackViewGravity::Leading);
    let close = button(mtm, "Close", None, true, actions);
    close.setKeyEquivalent(&NSString::from_str("\u{1b}"));
    row.addView_inGravity(&close, NSStackViewGravity::Trailing);
    full_width(&row);
    Retained::into_super(row)
}

/// A row as wide as the window without its margins: what it has on the
/// right stands at the right edge.
fn full_width(row: &NSStackView) {
    row.setTranslatesAutoresizingMaskIntoConstraints(false);
    row.widthAnchor()
        .constraintEqualToConstant(WIDTH)
        .setActive(true);
    row.setContentHuggingPriority_forOrientation(1.0, NSLayoutConstraintOrientation::Horizontal);
}

/// A click on a button of the window.
fn pressed(tag: isize) {
    let Some((shared, window, action)) = OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        let action = match tag {
            CLOSE => None,
            tag => Some(open.actions.get(usize::try_from(tag).ok()?)?.clone()),
        };
        Some((
            Arc::clone(&open.shared),
            Retained::clone(&open.window),
            action,
        ))
    }) else {
        return;
    };
    match action {
        None => window.close(),
        // The window stays: it shows the host as it changes.
        Some(action) => work(&shared, move |seams| actions::perform(&action, seams)),
    }
}
