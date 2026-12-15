//! The status window of a run: its title, its body, the code of the
//! approval alone on its line, one row for each step with its state, and
//! its buttons, as [`View`] says them.
//!
//! The windows live on the main thread, as all of AppKit: the worker of
//! the run asks for one ([`show`]) and tells it each change ([`changed`]);
//! the window reads the status again then. One window for each app: a
//! second run of an app brings its window to the front. The window is
//! AppKit's own, with its system font and colours, light or dark.

use std::cell::RefCell;
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, Ordering};

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{NSObject, ProtocolObject};
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSBackingStoreType, NSButton, NSColor, NSFont, NSImageView, NSLayoutAttribute,
    NSLayoutConstraintOrientation, NSLayoutPriorityRequired, NSStackView, NSStackViewGravity,
    NSTextField, NSUserInterfaceLayoutOrientation, NSView, NSWindow, NSWindowDelegate,
    NSWindowStyleMask,
};
use objc2_foundation::{
    NSArray, NSEdgeInsets, NSNotification, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};

use super::{Shared, copy_text, details_alert, line_picture, to_front};
use crate::tray::model::Icon;
use crate::tray::status::{Button, Row, Tracked, View};

/// The width of the text of the window, in points.
const WIDTH: f64 = 380.0;
/// The space around it.
const MARGIN: f64 = 20.0;
/// How many buttons a window has at most: the tag of a button is the id of
/// its window times this, plus its place.
const BUTTONS: isize = 8;

/// A status window that is open.
struct Open {
    shared: Arc<Shared>,
    tracked: Arc<Tracked>,
    /// Tells two windows of one app apart: one that closes and the next.
    id: isize,
    window: Retained<NSWindow>,
    /// What it shows now, and its buttons.
    view: Option<View>,
    buttons: Vec<Button>,
}

static NEXT_ID: AtomicIsize = AtomicIsize::new(1);

thread_local! {
    static OPEN: RefCell<Vec<Open>> = const { RefCell::new(Vec::new()) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
    /// The windows that closed, until AppKit is done with their close.
    static CLOSING: RefCell<Vec<Retained<NSWindow>>> = const { RefCell::new(Vec::new()) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: the buttons and the windows call it on the main
    //   thread only.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayStatusTarget"]
    struct Target;

    impl Target {
        /// A click on a button, or Enter on the default one.
        #[unsafe(method(pressed:))]
        fn pressed(&self, sender: &NSButton) {
            pressed(self.mtm(), sender);
        }
    }

    unsafe impl NSObjectProtocol for Target {}

    unsafe impl NSWindowDelegate for Target {
        /// The close box, or Close: the run goes on.
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, notification: &NSNotification) {
            let window = notification.object();
            closed(window.as_deref().map(|window| window as *const _ as *const NSWindow));
        }
    }
);

/// The target of the buttons and the delegate of the windows, made once.
fn target(mtm: MainThreadMarker) -> Retained<Target> {
    TARGET.with_borrow_mut(|target| {
        Retained::clone(target.get_or_insert_with(|| {
            let this = Target::alloc(mtm).set_ivars(());
            // SAFETY: `init` of `NSObject` takes no arguments.
            unsafe { msg_send![super(this), init] }
        }))
    })
}

/// Shows the window of `tracked`, or brings it to the front: one window for
/// each app.
pub(super) fn show(mtm: MainThreadMarker, shared: &Arc<Shared>, tracked: &Arc<Tracked>) {
    let found = OPEN.with_borrow(|open| {
        open.iter()
            .find(|open| open.tracked.key() == tracked.key())
            .map(|open| Retained::clone(&open.window))
    });
    if let Some(window) = found {
        // Another run of the app: the window follows its status.
        OPEN.with_borrow_mut(|open| {
            if let Some(open) = open.iter_mut().find(|open| open.window == window) {
                open.tracked = Arc::clone(tracked);
            }
        });
        tracked.set_shown(true);
        render(mtm, &window);
        to_front(mtm);
        window.makeKeyAndOrderFront(None);
        return;
    }
    let style =
        NSWindowStyleMask::Titled | NSWindowStyleMask::Closable | NSWindowStyleMask::Miniaturizable;
    let frame = NSRect::new(
        NSPoint::new(0.0, 0.0),
        NSSize::new(WIDTH + 2.0 * MARGIN, 160.0),
    );
    // SAFETY: a window of a style, with a buffer; the window is kept in
    // `OPEN` and not released when it closes, so it lives while it is
    // there.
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
    window.setTitle(&NSString::from_str(tracked.status().product()));
    let target = target(mtm);
    window.setDelegate(Some(ProtocolObject::from_ref(&*target)));
    // Shown from now: the end of the run is no notification.
    tracked.set_shown(true);
    OPEN.with_borrow_mut(|open| {
        open.push(Open {
            shared: Arc::clone(shared),
            tracked: Arc::clone(tracked),
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            window: Retained::clone(&window),
            view: None,
            buttons: Vec::new(),
        });
    });
    render(mtm, &window);
    window.center();
    to_front(mtm);
    window.makeKeyAndOrderFront(None);
}

/// The status of `tracked` changed: its window, when open, shows it.
pub(super) fn changed(mtm: MainThreadMarker, tracked: &Tracked) {
    let windows: Vec<Retained<NSWindow>> = OPEN.with_borrow(|open| {
        open.iter()
            .filter(|open| open.tracked.key() == tracked.key())
            .map(|open| Retained::clone(&open.window))
            .collect()
    });
    for window in windows {
        render(mtm, &window);
    }
}

/// Lays out the window again from the status of its run, when it changed.
/// The window keeps its top edge where it is.
fn render(mtm: MainThreadMarker, window: &NSWindow) {
    let Some((id, view)) = OPEN.with_borrow_mut(|open| {
        let open = open.iter_mut().find(|open| &*open.window == window)?;
        let view = open.tracked.status().view();
        if open.view.as_ref() == Some(&view) {
            return None;
        }
        open.view = Some(view.clone());
        open.buttons = view.buttons();
        Some((open.id, view))
    }) else {
        return;
    };
    let content = content(mtm, id, &view);
    let size = content.fittingSize();
    window.setContentView(Some(&content));
    let before = window.frame();
    let mut frame = window.frameRectForContentRect(NSRect::new(NSPoint::new(0.0, 0.0), size));
    frame.origin.x = before.origin.x;
    frame.origin.y = before.origin.y + before.size.height - frame.size.height;
    window.setFrame_display(frame, true);
}

/// The views of the window: the texts, the rows and the buttons, one
/// under the other on one left edge.
fn content(mtm: MainThreadMarker, id: isize, view: &View) -> Retained<NSView> {
    let stack = NSStackView::new(mtm);
    stack.setOrientation(NSUserInterfaceLayoutOrientation::Vertical);
    stack.setAlignment(NSLayoutAttribute::Leading);
    stack.setSpacing(8.0);
    stack.setEdgeInsets(NSEdgeInsets {
        top: MARGIN,
        left: MARGIN,
        bottom: MARGIN,
        right: MARGIN,
    });
    // With the default (low) hugging, the fitting size of a vertical stack
    // leaves out the inset on the trailing side: the window ends where its
    // widest view ends. Required hugging keeps the margin on the right too.
    // A row wider than `WIDTH` still widens the window instead of being cut,
    // because the button row below follows the width of the stack.
    stack.setHuggingPriority_forOrientation(
        NSLayoutPriorityRequired,
        NSLayoutConstraintOrientation::Horizontal,
    );
    let title = text(mtm, &view.title, &NSFont::boldSystemFontOfSize(15.0), None);
    stack.addArrangedSubview(&title);
    if let Some(body) = &view.body {
        stack.addArrangedSubview(&text(mtm, body, &system_font(), None));
    }
    if let Some(code) = &view.code {
        let font = NSFont::monospacedSystemFontOfSize_weight(
            22.0,
            // SAFETY: the constant of AppKit.
            unsafe { objc2_app_kit::NSFontWeightSemibold },
        );
        let code = text(mtm, code, &font, None);
        code.setSelectable(true);
        stack.addArrangedSubview(&code);
    }
    if let Some(address) = &view.address {
        let address = text(
            mtm,
            address,
            &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
            Some(&NSColor::secondaryLabelColor()),
        );
        address.setSelectable(true);
        stack.addArrangedSubview(&address);
    }
    if let Some(last) = stack.arrangedSubviews().lastObject() {
        stack.setCustomSpacing_afterView(14.0, &last);
    }
    for row in &view.rows {
        stack.addArrangedSubview(&row_view(mtm, row));
        if let Some(note) = &row.note {
            let note = text(
                mtm,
                note,
                &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
                Some(&NSColor::secondaryLabelColor()),
            );
            let note: &NSView = &note;
            let indented = NSStackView::stackViewWithViews(&NSArray::from_slice(&[note]), mtm);
            indented.setEdgeInsets(NSEdgeInsets {
                top: 0.0,
                left: 24.0 + if row.indent { 16.0 } else { 0.0 },
                bottom: 0.0,
                right: 0.0,
            });
            stack.addArrangedSubview(&indented);
        }
    }
    if let Some(last) = stack.arrangedSubviews().lastObject() {
        stack.setCustomSpacing_afterView(18.0, &last);
    }
    let buttons = button_row(mtm, id, view);
    stack.addArrangedSubview(&buttons);
    // The buttons end at the right margin, however wide the window is.
    buttons
        .widthAnchor()
        .constraintEqualToAnchor_constant(&stack.widthAnchor(), -2.0 * MARGIN)
        .setActive(true);
    Retained::into_super(stack)
}

fn system_font() -> Retained<NSFont> {
    NSFont::systemFontOfSize(NSFont::systemFontSize())
}

/// A text that breaks into lines at `WIDTH`, the width of the window
/// without its margins unless a long row widens it.
fn text(
    mtm: MainThreadMarker,
    text: &str,
    font: &NSFont,
    colour: Option<&NSColor>,
) -> Retained<NSTextField> {
    let field = NSTextField::wrappingLabelWithString(&NSString::from_str(text), mtm);
    field.setFont(Some(font));
    field.setPreferredMaxLayoutWidth(WIDTH);
    if let Some(colour) = colour {
        field.setTextColor(Some(colour));
    }
    field
}

/// A row of a step: its sign, its name, and its state in words, in the
/// secondary colour unless it needs the person.
fn row_view(mtm: MainThreadMarker, row: &Row) -> Retained<NSView> {
    let mut views: Vec<Retained<NSView>> = Vec::new();
    if let Some(picture) = line_picture(Icon::sign(row.sign)) {
        views.push(Retained::into_super(Retained::into_super(
            NSImageView::imageViewWithImage(&picture, mtm),
        )));
    }
    let label = NSTextField::labelWithString(&NSString::from_str(&row.label), mtm);
    label.setFont(Some(&system_font()));
    views.push(Retained::into_super(Retained::into_super(label)));
    if !row.state.is_empty() {
        let state = NSTextField::labelWithString(&NSString::from_str(&row.state), mtm);
        state.setFont(Some(&system_font()));
        let colour = if row.attention {
            NSColor::labelColor()
        } else {
            NSColor::secondaryLabelColor()
        };
        state.setTextColor(Some(&colour));
        views.push(Retained::into_super(Retained::into_super(state)));
    }
    let refs: Vec<&NSView> = views.iter().map(|view| &**view).collect();
    let stack = NSStackView::stackViewWithViews(&NSArray::from_slice(&refs), mtm);
    stack.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    stack.setSpacing(8.0);
    if row.indent {
        stack.setEdgeInsets(NSEdgeInsets {
            top: 0.0,
            left: 16.0,
            bottom: 0.0,
            right: 0.0,
        });
    }
    Retained::into_super(stack)
}

/// The buttons at the right edge, the last one the default one (Enter)
/// once the run ended. The row is at least as wide as the text; the caller
/// pins it to the width of the window.
fn button_row(mtm: MainThreadMarker, id: isize, view: &View) -> Retained<NSView> {
    let target = target(mtm);
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(12.0);
    let buttons = view.buttons();
    for (index, button) in buttons.iter().enumerate() {
        // SAFETY: `pressed:` is a method of the target that takes the
        // button; a thread-local keeps the target for the life of the
        // process.
        let control = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(button.label()),
                Some(&target),
                Some(sel!(pressed:)),
                mtm,
            )
        };
        control.setTag(id * BUTTONS + index as isize);
        if index + 1 == buttons.len() && *button == Button::Close {
            control.setKeyEquivalent(&NSString::from_str("\r"));
        }
        row.addView_inGravity(&control, NSStackViewGravity::Trailing);
    }
    row.setTranslatesAutoresizingMaskIntoConstraints(false);
    row.widthAnchor()
        .constraintGreaterThanOrEqualToConstant(WIDTH)
        .setActive(true);
    row.setContentHuggingPriority_forOrientation(1.0, NSLayoutConstraintOrientation::Horizontal);
    Retained::into_super(row)
}

/// A click on a button of a status window.
fn pressed(mtm: MainThreadMarker, sender: &NSButton) {
    let tag = sender.tag();
    let (id, index) = (tag / BUTTONS, tag % BUTTONS);
    let Some((window, shared, tracked, button)) = OPEN.with_borrow(|open| {
        let open = open.iter().find(|open| open.id == id)?;
        let button = *open.buttons.get(usize::try_from(index).ok()?)?;
        Some((
            Retained::clone(&open.window),
            Arc::clone(&open.shared),
            Arc::clone(&open.tracked),
            button,
        ))
    }) else {
        return;
    };
    match button {
        Button::Close => window.close(),
        Button::Cancel => {
            shared.runs.cancel(tracked.key());
            // Pressed once: the end of the run says the rest.
            sender.setEnabled(false);
            // A run that takes itself back says so at once, before its
            // next line comes.
            changed(mtm, &tracked);
        }
        Button::CopyAddress => {
            if let Some(address) = tracked.status().view().address {
                copy_text(&address);
            }
        }
        Button::Details => {
            let status = tracked.status();
            let text = match status.end_text() {
                Some(text) => text.to_owned(),
                None => status.view().title,
            };
            details_alert(mtm, status.product(), &text, status.lines());
        }
    }
}

/// A window closed: it leaves the list after its close is over, and its
/// run is no longer shown unless another window of the app took its place.
fn closed(window: Option<*const NSWindow>) {
    let Some(window) = window else {
        return;
    };
    let gone = OPEN.with_borrow_mut(|open| {
        let index = open
            .iter()
            .position(|open| Retained::as_ptr(&open.window) == window)?;
        Some(open.remove(index))
    });
    let Some(gone) = gone else {
        return;
    };
    let still = OPEN.with_borrow(|open| {
        open.iter()
            .any(|open| open.tracked.key() == gone.tracked.key())
    });
    if !still {
        gone.tracked.set_shown(false);
    }
    // The window is let go once AppKit is done with its close.
    gone.window.setDelegate(None);
    CLOSING.with_borrow_mut(|closing| closing.push(gone.window));
    DispatchQueue::main().exec_async(|| CLOSING.with_borrow_mut(Vec::clear));
}
