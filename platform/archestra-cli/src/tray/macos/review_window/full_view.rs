//! The full view of a session, a rule file or a skill: a large window of
//! its own, as any other, with the whole text, the messages of the
//! person and of Claude in order, with the words of the search marked.
//!
//! - Previous and Next go through the marked words; Find… (⌘F) opens the
//!   find bar of the text, for any other words.
//! - Close, Esc or the close box closes it. The person makes it larger or
//!   smaller as any window. The wizard stays as it was.
//! - A session is read off the main thread, as the preview. There is one
//!   full view at most: opened on another row, it shows that row.
//!
//! The text stays in a column that is easy to read, in the middle of the
//! window.

use std::sync::atomic::{AtomicBool, Ordering};

use objc2_app_kit::{
    NSBezelStyle, NSControlSize, NSEventModifierFlags, NSFindPanelAction, NSScreen,
};

use super::*;
use crate::tray::review_wizard::{
    FULL_VIEW_CLOSE, FULL_VIEW_FIND, FULL_VIEW_NEXT, FULL_VIEW_PREVIOUS, FullView, marked_line,
    next_mark,
};

/// The size of the window where the screen is not known, its share of the
/// screen, and the smallest.
const VIEW_SIZE: (f64, f64) = (1000.0, 760.0);
const VIEW_SHARE: f64 = 0.85;
const VIEW_MIN_SIZE: (f64, f64) = (520.0, 360.0);
/// The widest column of text, and the least room at its sides.
const COLUMN: f64 = 820.0;
const SIDE: f64 = 28.0;
/// The size of the text.
const TEXT_SIZE: f64 = 14.0;
/// The buttons of the bar at the top, by their place.
const FIND: usize = 0;
const PREVIOUS: usize = 1;
const NEXT_MARK: usize = 2;
const CLOSE: usize = 3;
const VIEW_BUTTONS: [&str; 4] = [
    FULL_VIEW_FIND,
    FULL_VIEW_PREVIOUS,
    FULL_VIEW_NEXT,
    FULL_VIEW_CLOSE,
];

/// The views of the full view that is open.
struct View {
    window: Retained<FullWindow>,
    title: Retained<NSTextField>,
    detail: Retained<NSTextField>,
    /// Which marked words it shows: "3 of 12 marked".
    place: Retained<NSTextField>,
    text_scroll: Retained<NSScrollView>,
    text: Retained<NSTextView>,
    buttons: [Retained<NSButton>; 4],
    /// The ranges of the marked words, and the one it went to last.
    marks: RefCell<Vec<NSRange>>,
    at: Cell<Option<usize>>,
    /// The read of the session that it waits for: its number and its stop.
    reading: RefCell<Option<(usize, Arc<AtomicBool>)>>,
}

thread_local! {
    static VIEW: RefCell<Option<Rc<View>>> = const { RefCell::new(None) };
    static VIEW_TARGET: RefCell<Option<Retained<ViewTarget>>> = const { RefCell::new(None) };
    /// The number of the last read.
    static READS: Cell<usize> = const { Cell::new(0) };
    /// The window that closed, until AppKit is done with its close.
    static VIEW_CLOSING: RefCell<Option<Retained<FullWindow>>> = const { RefCell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSWindow` has no rules for a subclass that only answers Esc.
    // - `MainThreadOnly`: a window is.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSWindow, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTraySessionsFullView"]
    struct FullWindow;

    impl FullWindow {
        /// Esc closes it, unless a view before it takes Esc: the find bar
        /// closes first.
        #[unsafe(method(cancelOperation:))]
        fn cancel_operation(&self, _sender: Option<&AnyObject>) {
            self.close();
        }
    }
);

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: AppKit calls it on the main thread only: the
    //   buttons and the window.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTraySessionsFullViewTarget"]
    struct ViewTarget;

    impl ViewTarget {
        /// Previous, Next or Close.
        #[unsafe(method(pressed:))]
        fn pressed(&self, sender: &NSButton) {
            if let Ok(index) = usize::try_from(sender.tag()) {
                view_pressed(index);
            }
        }
    }

    unsafe impl NSObjectProtocol for ViewTarget {}

    unsafe impl NSWindowDelegate for ViewTarget {
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _notification: &NSNotification) {
            view_closed();
        }

        #[unsafe(method(windowDidResize:))]
        fn window_did_resize(&self, _notification: &NSNotification) {
            if let Some(view) = view() {
                lay_out_view(&view);
            }
        }
    }
);

fn view_target(mtm: MainThreadMarker) -> Retained<ViewTarget> {
    VIEW_TARGET.with_borrow_mut(|target| {
        Retained::clone(target.get_or_insert_with(|| {
            let this = ViewTarget::alloc(mtm).set_ivars(());
            // SAFETY: `init` of `NSObject` takes no arguments.
            unsafe { msg_send![super(this), init] }
        }))
    })
}

fn view() -> Option<Rc<View>> {
    VIEW.with_borrow(Clone::clone)
}

/// Opens the full view of row `item` of the list of the step, or shows it
/// in the one that is open.
pub(super) fn open_full_view(mtm: MainThreadMarker, item: usize) {
    let Some(full) = with_wizard(|wizard| wizard.full_view(item)).flatten() else {
        return;
    };
    let FullView {
        title,
        detail,
        parts,
        job,
    } = full;
    let view = view().unwrap_or_else(|| {
        let made = Rc::new(make_view(mtm));
        VIEW.set(Some(Rc::clone(&made)));
        made
    });
    if let Some((_, stop)) = view.reading.take() {
        stop.store(true, Ordering::Relaxed);
    }
    view.window.setTitle(&NSString::from_str(&title));
    view.title.setStringValue(&NSString::from_str(&title));
    view.detail.setStringValue(&NSString::from_str(&detail));
    show_text(&view, &parts);
    if let Some(job) = job {
        let number = READS.get() + 1;
        READS.set(number);
        let stop = Arc::new(AtomicBool::new(false));
        view.reading.replace(Some((number, Arc::clone(&stop))));
        std::thread::spawn(move || {
            if let Some(preview) = job.run(&stop) {
                on_main(move || read(number, &preview));
            }
        });
    }
    lay_out_view(&view);
    to_front(mtm);
    view.window.makeKeyAndOrderFront(None);
    view.window.makeFirstResponder(Some(&view.text));
}

/// A read of a session ended: the full view shows it, when it waits for it.
fn read(number: usize, preview: &Preview) {
    let Some(view) = view() else {
        return;
    };
    if view
        .reading
        .borrow()
        .as_ref()
        .is_none_or(|(waits_for, _)| *waits_for != number)
    {
        return;
    }
    view.reading.replace(None);
    show_text(&view, &preview.parts());
    lay_out_view(&view);
}

fn make_view(mtm: MainThreadMarker) -> View {
    let target = view_target(mtm);
    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Miniaturizable
        | NSWindowStyleMask::Resizable;
    // Most of the screen, as it opens.
    let size = NSScreen::mainScreen(mtm).map_or(NSSize::new(VIEW_SIZE.0, VIEW_SIZE.1), |screen| {
        let room = screen.visibleFrame().size;
        NSSize::new(
            (room.width * VIEW_SHARE).max(VIEW_MIN_SIZE.0),
            (room.height * VIEW_SHARE).max(VIEW_MIN_SIZE.1),
        )
    });
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), size);
    let window: Retained<FullWindow> = {
        let this = FullWindow::alloc(mtm).set_ivars(());
        // SAFETY: the initializer of `NSWindow` with a frame, a style and a
        // buffer.
        unsafe {
            msg_send![
                super(this),
                initWithContentRect: frame,
                styleMask: style,
                backing: NSBackingStoreType::Buffered,
                defer: false
            ]
        }
    };
    // SAFETY: the window is kept in `VIEW` and not released when it closes,
    // so it lives while it is there.
    unsafe { window.setReleasedWhenClosed(false) };
    window.setContentMinSize(NSSize::new(VIEW_MIN_SIZE.0, VIEW_MIN_SIZE.1));
    window.setDelegate(Some(ProtocolObject::from_ref(&*target)));
    let content: Retained<Content> = {
        let this = Content::alloc(mtm).set_ivars(());
        // SAFETY: `initWithFrame:` of `NSView` takes a rectangle.
        unsafe { msg_send![super(this), initWithFrame: frame] }
    };
    window.setContentView(Some(&content));

    let title = NSTextField::labelWithString(&NSString::from_str(""), mtm);
    title.setFont(Some(&NSFont::boldSystemFontOfSize(17.0)));
    title.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
    let detail = NSTextField::labelWithString(&NSString::from_str(""), mtm);
    detail.setFont(Some(&system_font()));
    detail.setTextColor(Some(&NSColor::secondaryLabelColor()));
    detail.setLineBreakMode(NSLineBreakMode::ByTruncatingMiddle);
    let place = NSTextField::labelWithString(&NSString::from_str(""), mtm);
    place.setFont(Some(&system_font()));
    place.setTextColor(Some(&NSColor::secondaryLabelColor()));
    place.setAlignment(NSTextAlignment::Right);

    let text_scroll = NSTextView::scrollableTextView(mtm);
    text_scroll.setBorderType(NSBorderType::NoBorder);
    let text = text_scroll
        .documentView()
        .and_then(|view| view.downcast::<NSTextView>().ok())
        .unwrap_or_else(|| NSTextView::new(mtm));
    text.setEditable(false);
    text.setSelectable(true);
    text.setUsesFindBar(true);
    text.setIncrementalSearchingEnabled(true);
    // SAFETY: the layout manager of the text view, while the view lives.
    if let Some(layout) = unsafe { text.layoutManager() } {
        // A long session lays out only what shows.
        layout.setAllowsNonContiguousLayout(true);
    }

    let buttons: [Retained<NSButton>; 4] = std::array::from_fn(|index| {
        // SAFETY: Find… goes to the text view, which takes the button as
        // the sender of the find bar; the others go to the target, which a
        // thread-local keeps for the life of the process.
        let button = unsafe {
            if index == FIND {
                NSButton::buttonWithTitle_target_action(
                    &NSString::from_str(VIEW_BUTTONS[index]),
                    Some(&text),
                    Some(sel!(performFindPanelAction:)),
                    mtm,
                )
            } else {
                NSButton::buttonWithTitle_target_action(
                    &NSString::from_str(VIEW_BUTTONS[index]),
                    Some(&target),
                    Some(sel!(pressed:)),
                    mtm,
                )
            }
        };
        button.setBezelStyle(NSBezelStyle::Push);
        button.setControlSize(NSControlSize::Regular);
        button.setTag(if index == FIND {
            NSFindPanelAction::ShowFindPanel.0 as isize
        } else {
            index as isize
        });
        button
    });
    // ⌘F, as in the menu; Previous and Next also with ⌘[ and ⌘].
    for (index, key) in [(FIND, "f"), (PREVIOUS, "["), (NEXT_MARK, "]")] {
        buttons[index].setKeyEquivalent(&NSString::from_str(key));
        buttons[index].setKeyEquivalentModifierMask(NSEventModifierFlags::Command);
    }

    for view in [&*title as &NSView, &detail, &place, &text_scroll] {
        content.addSubview(view);
    }
    for button in &buttons {
        content.addSubview(button);
    }
    window.center();
    View {
        window,
        title,
        detail,
        place,
        text_scroll,
        text,
        buttons,
        marks: RefCell::new(Vec::new()),
        at: Cell::new(None),
        reading: RefCell::new(None),
    }
}

/// Puts the parts in the text, from its start.
fn show_text(view: &View, parts: &[(String, PreviewLook)]) {
    let (text, marks) = attributed(parts, TEXT_SIZE);
    // SAFETY: the text view of the window has its storage; it is changed on
    // the main thread.
    if let Some(storage) = unsafe { view.text.textStorage() } {
        storage.setAttributedString(&text);
    }
    view.text.setSelectedRange(NSRange::new(0, 0));
    view.text.scrollRangeToVisible(NSRange::new(0, 0));
    view.marks.replace(marks);
    view.at.set(None);
    show_place(view);
}

/// Which marked words it shows, and the buttons that go through them.
fn show_place(view: &View) {
    let count = view.marks.borrow().len();
    let line = marked_line(count, view.at.get());
    view.place.setStringValue(&NSString::from_str(&line));
    for index in [PREVIOUS, NEXT_MARK] {
        view.buttons[index].setHidden(count == 0);
    }
}

fn view_pressed(index: usize) {
    let Some(view) = view() else {
        return;
    };
    match index {
        CLOSE => view.window.close(),
        PREVIOUS | NEXT_MARK => {
            let count = view.marks.borrow().len();
            let Some(at) = next_mark(count, view.at.get(), index == NEXT_MARK) else {
                return;
            };
            view.at.set(Some(at));
            let range = view.marks.borrow()[at];
            view.text.setSelectedRange(range);
            view.text.scrollRangeToVisible(range);
            view.text.showFindIndicatorForRange(range);
            show_place(&view);
            lay_out_view(&view);
        }
        _ => {}
    }
}

/// The bar at the top: the title and where it is from on the left, the
/// buttons on the right; the text under it, in a column in the middle.
fn lay_out_view(view: &View) {
    let Some(content) = view.window.contentView() else {
        return;
    };
    let size = content.frame().size;
    let place = |view: &NSView, x: f64, y: f64, width: f64, height: f64| {
        view.setFrame(NSRect::new(
            NSPoint::new(x, y),
            NSSize::new(width.max(0.0), height.max(0.0)),
        ));
    };
    let top = 16.0;
    let button_height = view.buttons[CLOSE].fittingSize().height;
    let mut right = size.width - MARGIN;
    for index in [CLOSE, NEXT_MARK, PREVIOUS, FIND] {
        let button = &view.buttons[index];
        if button.isHidden() {
            continue;
        }
        let width = button.fittingSize().width.max(BUTTON_MIN_WIDTH);
        right -= width;
        place(button, right, top, width, button_height);
        right -= if index == FIND || index == CLOSE {
            BUTTON_GAP
        } else {
            6.0
        };
    }
    let place_width = view.place.fittingSize().width;
    if place_width > 0.0 && view.place.stringValue().length() > 0 {
        right -= place_width;
        place(
            &view.place,
            right,
            top + (button_height - 17.0) / 2.0,
            place_width,
            17.0,
        );
        right -= BUTTON_GAP;
    } else {
        place(&view.place, 0.0, 0.0, 0.0, 0.0);
    }
    let left_width = right - MARGIN - BUTTON_GAP;
    place(&view.title, MARGIN, top, left_width, 22.0);
    place(&view.detail, MARGIN, top + 24.0, left_width, 17.0);
    let text_top = top + 24.0 + 17.0 + 12.0;
    place(
        &view.text_scroll,
        0.0,
        text_top,
        size.width,
        size.height - text_top,
    );
    let side = ((size.width - COLUMN) / 2.0).max(SIDE);
    view.text.setTextContainerInset(NSSize::new(side, 18.0));
}

/// The window closed: a read stops, and the window is let go once AppKit is
/// done with its close.
fn view_closed() {
    let Some(view) = VIEW.take() else {
        return;
    };
    if let Some((_, stop)) = view.reading.take() {
        stop.store(true, Ordering::Relaxed);
    }
    view.window.setDelegate(None);
    VIEW_CLOSING.set(Some(Retained::clone(&view.window)));
    on_main(|| VIEW_CLOSING.set(None));
}

/// The wizard closed: its full view closes too.
pub(super) fn close_full_view() {
    if let Some(view) = view() {
        view.window.close();
    }
}
