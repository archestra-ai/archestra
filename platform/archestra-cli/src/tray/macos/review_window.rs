//! The review wizard of the Claude Code sessions on macOS: an AppKit
//! window with the four steps of [`review_wizard`], the same words and
//! buttons as on Windows.
//!
//! - The first three steps: a search field with the state of the search,
//!   the choice of how many sessions to propose (the first step), a list
//!   with a check box on each row, the preview of the selected session or
//!   file under it (the second and third steps), and the totals of what
//!   goes.
//! - The last step: a bar, how far the upload is, and the lines it printed,
//!   such as the sign-in of this computer.
//!
//! The window lives on the main thread, as all of AppKit. The tray action
//! that opens it waits on its worker for the third step ([`open`]), then
//! runs the upload and shows it here through the view of the wizard. The
//! reads of the sessions, the searches and the previews run on threads of
//! their own and come back to the main thread. There is one window at
//! most: opened again, it comes to the front. The person can make it
//! larger or full screen, and drag the grip between the list and the preview
//! to give the preview more or less room (a double-click gives it its
//! height back); it lays its views out from the top, as the window of
//! Windows does.
//! - Full view, over the preview, or a double-click on a row opens the
//!   whole session, rule file or skill in a large window ([`full_view`]).
//! - The tray has no menu bar: the window gives the app a main menu that
//!   does not show, so that the keys of the Edit menu, such as ⌘C, ⌘V and
//!   ⌘F, work in its windows.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::mpsc::Sender;

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::Sel;
use objc2::runtime::{AnyObject, NSObject, ProtocolObject};
use objc2::{AllocAnyThread, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSAlert, NSAlertStyle, NSApplication, NSBackingStoreType, NSBezierPath, NSBorderType, NSButton,
    NSColor, NSControlStateValueOff, NSControlStateValueOn, NSControlTextEditingDelegate, NSCursor,
    NSEvent, NSFont, NSLineBreakMode, NSMenu, NSMenuItem, NSPopUpButton, NSProgressIndicator,
    NSProgressIndicatorStyle, NSResponder, NSScrollView, NSSearchField, NSTableColumn,
    NSTableColumnResizingOptions, NSTableView, NSTableViewColumnAutoresizingStyle,
    NSTableViewDataSource, NSTableViewDelegate, NSTextAlignment, NSTextField, NSTextView, NSView,
    NSWindow, NSWindowCollectionBehavior, NSWindowDelegate, NSWindowStyleMask,
};
use objc2_foundation::{
    NSAttributedString, NSAttributedStringKey, NSDictionary, NSIndexSet, NSInteger,
    NSMutableAttributedString, NSNotification, NSObjectProtocol, NSPoint, NSRange, NSRect, NSSize,
    NSString, NSTimer,
};

use self::full_view::{close_full_view, open_full_view};
use super::to_front;
use crate::sessions::{LIMITS, Look as PreviewLook, Preview, SearchResult};
use crate::tray::actions::sessions::{Confirmed, ReviewWindow};
use crate::tray::review_wizard::{
    AGENT_ADD, AGENT_TIP, AgentButton, BACK, BUTTONS, CANCEL, Column, FULL_VIEW, FULL_VIEW_TIP,
    Field, LEAVE_OUT, LEFT, LIMIT_LABEL, ListRow, NEXT, Opened, PREVIEW_LABEL, PROJECT_COLUMNS,
    Pressed, PreviewRun, RIGHT, SEARCH_CUE, SELECT_ALL, SELECT_NONE, SESSION_COLUMNS,
    SESSION_STATE_COLUMN, SETUP_COLUMNS, SearchRun, SearchStart, Step, StepView, Wake, Wizard,
    add_agent, check_agent, limit_text,
};

mod full_view;

/// The size of the window when it opens, and the smallest the person can
/// make it, in points: those of the window of Windows at 100%.
const SIZE: (f64, f64) = (900.0, 720.0);
const MIN_SIZE: (f64, f64) = (560.0, 420.0);
/// The space around the views.
const MARGIN: f64 = 20.0;
/// The space between two buttons, the narrowest a button is, and the space
/// between the buttons and what is above them.
const BUTTON_GAP: f64 = 12.0;
const BUTTON_MIN_WIDTH: f64 = 88.0;
const SECTION_GAP: f64 = 16.0;
/// The height of the row of the search, and of a row of a list.
const FIELD_HEIGHT: f64 = 24.0;
const ROW_HEIGHT: f64 = 20.0;
/// The preview takes this share of the room of the list, within the
/// bounds.
const PREVIEW_SHARE: f64 = 0.4;
const PREVIEW_HEIGHT: (f64, f64) = (80.0, 220.0);
/// The room of the grip between the list and the preview, and the least
/// that the person can leave to each of them by dragging it.
const GRIP: f64 = 12.0;
/// The row over the preview: its name, and Full view at its end.
const PREVIEW_HEADER: f64 = 24.0;
const LEAST_PANE: f64 = 60.0;
/// The bar of the upload reads its progress this often, in seconds.
const TICK: f64 = 0.5;
/// The tag of a check box of a list: the list times this, plus the row.
const ROWS_PER_LIST: isize = 1 << 24;
/// The identifier of the column of the check boxes; the others have their
/// place in the columns of the step.
const CHECK_COLUMN: &str = "check";
/// The lists, by their place: the projects, the sessions, the files.
const LISTS: usize = 3;

/// The views of the window that is open.
struct Controls {
    window: Retained<NSWindow>,
    heading: Retained<NSTextField>,
    text: Retained<NSTextField>,
    search: Retained<NSSearchField>,
    search_state: Retained<NSTextField>,
    limit_label: Retained<NSTextField>,
    limit: Retained<NSPopUpButton>,
    /// The list of each step that chooses, in its scroll view.
    lists: [Retained<NSScrollView>; LISTS],
    tables: [Retained<NSTableView>; LISTS],
    preview: Retained<NSScrollView>,
    preview_text: Retained<NSTextView>,
    /// Between the list and the preview: dragged, it moves the line
    /// between them.
    grip: Retained<Grip>,
    /// The name of the preview, and the button over it that opens the
    /// selected row in a large window.
    preview_label: Retained<NSTextField>,
    full: Retained<NSButton>,
    totals: Retained<NSTextField>,
    bar: Retained<NSProgressIndicator>,
    status: Retained<NSTextField>,
    log: Retained<NSScrollView>,
    log_text: Retained<NSTextView>,
    buttons: [Retained<NSButton>; BUTTONS],
    /// Adds the MCP server of the sessions to Claude Code, at the right of
    /// the heading.
    agent: Retained<NSButton>,
    /// The timer of the bar, while the upload runs.
    timer: RefCell<Option<Retained<NSTimer>>>,
}

thread_local! {
    static WIZARD: RefCell<Option<Wizard>> = const { RefCell::new(None) };
    /// Where Claude Code stands with the MCP server of the sessions.
    static AGENT: RefCell<AgentButton> = const { RefCell::new(AgentButton::Checking) };
    static CONTROLS: RefCell<Option<Rc<Controls>>> = const { RefCell::new(None) };
    /// The rows that each list shows: the lists read them as they draw.
    static ROWS: RefCell<[Vec<ListRow>; LISTS]> = const { RefCell::new([Vec::new(), Vec::new(), Vec::new()]) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
    /// The height of the preview that the person chose with the grip, for
    /// the life of the process; `None`: the height of the layout.
    static PREVIEW: Cell<Option<f64>> = const { Cell::new(None) };
    /// The preview as the layout placed it last, and where a drag of the
    /// grip started: its height then, and the height of the pointer.
    static PLACED_PREVIEW: Cell<f64> = const { Cell::new(0.0) };
    static DRAG: Cell<Option<(f64, f64)>> = const { Cell::new(None) };
    /// The window that closed, until AppKit is done with its close.
    static CLOSING: RefCell<Option<Retained<NSWindow>>> = const { RefCell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: AppKit calls it on the main thread only: the
    //   controls, the lists, the window and the timer.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTraySessionsTarget"]
    struct Target;

    impl Target {
        /// A button of the wizard.
        #[unsafe(method(pressed:))]
        fn pressed(&self, sender: &NSButton) {
            if let Ok(index) = usize::try_from(sender.tag()) {
                pressed(index);
            }
        }

        /// The check box of a row of a list.
        #[unsafe(method(checked:))]
        fn checked(&self, sender: &NSButton) {
            checked(sender);
        }

        /// The search field: Enter, or a pause in the typing.
        #[unsafe(method(searched:))]
        fn searched(&self, sender: &NSSearchField) {
            search(&sender.stringValue().to_string());
        }

        /// The choice of how many sessions to propose.
        #[unsafe(method(limited:))]
        fn limited(&self, sender: &NSPopUpButton) {
            if let Ok(index) = usize::try_from(sender.indexOfSelectedItem()) {
                with_wizard(|wizard| wizard.set_limit(index));
                render();
            }
        }

        /// Add to Claude Code.
        #[unsafe(method(agent:))]
        fn agent(&self, _sender: &NSButton) {
            add_to_claude_code();
        }

        /// Full view: the selected row of the list of the step.
        #[unsafe(method(full:))]
        fn full(&self, _sender: &NSButton) {
            full(None);
        }

        /// A double-click on a row of a list.
        #[unsafe(method(opened:))]
        fn opened(&self, table: &NSTableView) {
            if let Ok(row) = usize::try_from(table.clickedRow()) {
                full(Some((table, row)));
            }
        }

        /// The timer of the bar of the upload.
        #[unsafe(method(tick:))]
        fn tick(&self, _timer: &NSTimer) {
            tick();
        }
    }

    unsafe impl NSObjectProtocol for Target {}

    unsafe impl NSWindowDelegate for Target {
        /// The close box, Close or Cancel: an upload goes on.
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _notification: &NSNotification) {
            closed();
        }

        #[unsafe(method(windowDidResize:))]
        fn window_did_resize(&self, _notification: &NSNotification) {
            render();
        }
    }

    unsafe impl NSTableViewDataSource for Target {
        #[unsafe(method(numberOfRowsInTableView:))]
        fn number_of_rows(&self, table: &NSTableView) -> NSInteger {
            let list = usize::try_from(table.tag()).unwrap_or(usize::MAX);
            ROWS.with_borrow(|rows| rows.get(list).map_or(0, Vec::len)) as NSInteger
        }
    }

    unsafe impl NSControlTextEditingDelegate for Target {}

    unsafe impl NSTableViewDelegate for Target {
        #[unsafe(method_id(tableView:viewForTableColumn:row:))]
        fn view_for(
            &self,
            table: &NSTableView,
            column: Option<&NSTableColumn>,
            row: NSInteger,
        ) -> Option<Retained<NSView>> {
            cell_view(self.mtm(), table, column, row)
        }

        #[unsafe(method(tableViewSelectionDidChange:))]
        fn selection_changed(&self, notification: &NSNotification) {
            let table = notification
                .object()
                .and_then(|object| object.downcast::<NSTableView>().ok());
            if let Some(table) = table {
                selection_changed(&table);
            }
        }
    }
);

define_class!(
    // SAFETY:
    // - `NSView` has no rules for a subclass that only says it is flipped.
    // - `MainThreadOnly`: a view is.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTraySessionsContent"]
    struct Content;

    impl Content {
        /// The views are laid out from the top.
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> bool {
            true
        }
    }
);

define_class!(
    // SAFETY:
    // - `NSView` has no rules for a subclass that draws itself and takes
    //   the mouse.
    // - `MainThreadOnly`: a view is.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTraySessionsGrip"]
    struct Grip;

    impl Grip {
        /// A short bar in its middle says that it can be dragged.
        #[unsafe(method(drawRect:))]
        fn draw_rect(&self, _dirty: NSRect) {
            let bounds = self.bounds();
            let bar = NSRect::new(
                NSPoint::new(
                    bounds.origin.x + bounds.size.width / 2.0 - 18.0,
                    bounds.origin.y + bounds.size.height / 2.0 - 2.0,
                ),
                NSSize::new(36.0, 4.0),
            );
            NSColor::tertiaryLabelColor().setFill();
            NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(bar, 2.0, 2.0).fill();
        }

        /// The cursor of a divider. `rowResizeCursor` is from macOS 15 on:
        /// the older one is on every version.
        #[unsafe(method(resetCursorRects))]
        #[allow(deprecated)]
        fn reset_cursor_rects(&self) {
            self.addCursorRect_cursor(self.bounds(), &NSCursor::resizeUpDownCursor());
        }

        /// A press starts a drag; a double-click gives the preview its
        /// height back.
        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            if event.clickCount() >= 2 {
                PREVIEW.set(None);
                DRAG.set(None);
                render();
                return;
            }
            DRAG.set(Some((PLACED_PREVIEW.get(), event.locationInWindow().y)));
        }

        /// The preview follows the pointer: up makes it taller.
        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            if let Some((height, from)) = DRAG.get() {
                PREVIEW.set(Some(height + event.locationInWindow().y - from));
                render();
            }
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, _event: &NSEvent) {
            DRAG.set(None);
        }
    }
);

/// The target of the controls, the lists and the window, made once.
fn target(mtm: MainThreadMarker) -> Retained<Target> {
    TARGET.with_borrow_mut(|target| {
        Retained::clone(target.get_or_insert_with(|| {
            let this = Target::alloc(mtm).set_ivars(());
            // SAFETY: `init` of `NSObject` takes no arguments.
            unsafe { msg_send![super(this), init] }
        }))
    })
}

fn controls() -> Option<Rc<Controls>> {
    CONTROLS.with_borrow(Clone::clone)
}

/// Works on the wizard of the window that is open. AppKit is not called
/// inside: a call can come back here.
fn with_wizard<T>(work: impl FnOnce(&mut Wizard) -> T) -> Option<T> {
    WIZARD.with_borrow_mut(|wizard| wizard.as_mut().map(work))
}

/// The list of a step, by its place.
fn list_of(step: Step) -> Option<usize> {
    match step {
        Step::Projects => Some(0),
        Step::Sessions => Some(1),
        Step::Setup => Some(2),
        Step::Upload => None,
    }
}

fn columns_of(list: usize) -> &'static [Column] {
    match list {
        0 => &PROJECT_COLUMNS,
        1 => &SESSION_COLUMNS,
        _ => &SETUP_COLUMNS,
    }
}

/// Wakes the main thread: `work` runs there, with the window open or not.
fn on_main(work: impl FnOnce() + Send + 'static) {
    DispatchQueue::main().exec_async(work);
}

/// Opens the window on the main thread. `confirm` gets the review as the
/// person confirms it, with the window for the upload, or `None`: they
/// closed the window, or it is open already and comes to the front.
pub(super) fn open(
    mtm: MainThreadMarker,
    window_of: ReviewWindow,
    confirm: Sender<Option<Confirmed>>,
) {
    if let Some(controls) = controls() {
        let _ = confirm.send(None);
        to_front(mtm);
        controls.window.makeKeyAndOrderFront(None);
        return;
    }
    edit_keys(mtm);
    let title = window_of.title.clone();
    let wake: Wake = Arc::new(|| on_main(upload_changed));
    let Opened { wizard, load } = Wizard::open(window_of, confirm, wake);
    let attached = wizard.attached;
    let controls = Rc::new(make(mtm, &title));
    WIZARD.set(Some(wizard));
    CONTROLS.set(Some(Rc::clone(&controls)));
    ROWS.with_borrow_mut(|rows| rows.iter_mut().for_each(Vec::clear));
    if attached {
        // The lines of the upload so far, and its bar from now on.
        start_upload(mtm, &controls);
        upload_changed();
    } else if let Some(load) = load {
        // The read, off this thread: the window answers meanwhile.
        std::thread::spawn(move || {
            let read = load();
            on_main(move || loaded(read));
        });
    }
    AGENT.set(AgentButton::Checking);
    check_agent(|state| {
        on_main(move || {
            AGENT.set(state);
            render();
        });
    });
    render();
    controls.window.center();
    to_front(mtm);
    controls.window.makeKeyAndOrderFront(None);
}

/// Makes the window and its views, all of them: each step shows its own.
fn make(mtm: MainThreadMarker, title: &str) -> Controls {
    let target = target(mtm);
    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Miniaturizable
        | NSWindowStyleMask::Resizable;
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(SIZE.0, SIZE.1));
    // SAFETY: a window of a style, with a buffer; it is kept in `CONTROLS`
    // and not released when it closes, so it lives while it is there.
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
    window.setTitle(&NSString::from_str(title));
    window.setContentMinSize(NSSize::new(MIN_SIZE.0, MIN_SIZE.1));
    // The green button takes it to full screen.
    window.setCollectionBehavior(NSWindowCollectionBehavior::FullScreenPrimary);
    window.setDelegate(Some(ProtocolObject::from_ref(&*target)));
    let content: Retained<Content> = {
        let this = Content::alloc(mtm).set_ivars(());
        // SAFETY: `initWithFrame:` of `NSView` takes a rectangle.
        unsafe { msg_send![super(this), initWithFrame: frame] }
    };
    window.setContentView(Some(&content));

    let heading = NSTextField::wrappingLabelWithString(&NSString::from_str(""), mtm);
    heading.setFont(Some(&NSFont::boldSystemFontOfSize(15.0)));
    let text = NSTextField::wrappingLabelWithString(&NSString::from_str(""), mtm);
    text.setFont(Some(&system_font()));
    let search = NSSearchField::new(mtm);
    search.setPlaceholderString(Some(&NSString::from_str(SEARCH_CUE)));
    // A pause in the typing searches, as Enter does.
    search.setSendsSearchStringImmediately(false);
    // SAFETY: `searched:` is a method of the target that takes the field;
    // a thread-local keeps the target for the life of the process.
    unsafe {
        search.setTarget(Some(&target));
        search.setAction(Some(sel!(searched:)));
    }
    let search_state = secondary_label(mtm);
    let limit_label = NSTextField::labelWithString(&NSString::from_str(LIMIT_LABEL), mtm);
    limit_label.setFont(Some(&system_font()));
    let limit =
        NSPopUpButton::initWithFrame_pullsDown(NSPopUpButton::alloc(mtm), NSRect::ZERO, false);
    for known in LIMITS {
        limit.addItemWithTitle(&NSString::from_str(&limit_text(known)));
    }
    // SAFETY: as for the search field.
    unsafe {
        limit.setTarget(Some(&target));
        limit.setAction(Some(sel!(limited:)));
    }
    let made: Vec<(Retained<NSScrollView>, Retained<NSTableView>)> = (0..LISTS)
        .map(|list| list_view(mtm, &target, list))
        .collect();
    let (preview, preview_text) = text_box(mtm, &system_font());
    let grip: Retained<Grip> = {
        let this = Grip::alloc(mtm).set_ivars(());
        // SAFETY: `initWithFrame:` of `NSView` takes a rectangle.
        unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] }
    };
    // SAFETY: `full:` is a method of the target that takes the button; a
    // thread-local keeps the target for the life of the process.
    let full = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str(FULL_VIEW),
            Some(&target),
            Some(sel!(full:)),
            mtm,
        )
    };
    full.setControlSize(objc2_app_kit::NSControlSize::Small);
    full.setFont(Some(&NSFont::systemFontOfSize(
        NSFont::smallSystemFontSize(),
    )));
    full.setToolTip(Some(&NSString::from_str(FULL_VIEW_TIP)));
    let preview_label = NSTextField::labelWithString(&NSString::from_str(PREVIEW_LABEL), mtm);
    preview_label.setFont(Some(&NSFont::boldSystemFontOfSize(
        NSFont::smallSystemFontSize(),
    )));
    preview_label.setTextColor(Some(&NSColor::secondaryLabelColor()));
    let totals = secondary_label(mtm);
    let bar = NSProgressIndicator::new(mtm);
    bar.setStyle(NSProgressIndicatorStyle::Bar);
    bar.setIndeterminate(false);
    bar.setMinValue(0.0);
    bar.setMaxValue(1.0);
    let status = NSTextField::wrappingLabelWithString(&NSString::from_str(""), mtm);
    status.setFont(Some(&system_font()));
    let (log, log_text) = text_box(
        mtm,
        &NSFont::monospacedSystemFontOfSize_weight(
            NSFont::smallSystemFontSize(),
            // SAFETY: the constant of AppKit.
            unsafe { objc2_app_kit::NSFontWeightRegular },
        ),
    );
    let buttons: [Retained<NSButton>; BUTTONS] = std::array::from_fn(|index| {
        // SAFETY: `pressed:` is a method of the target that takes the
        // button; a thread-local keeps the target for the life of the
        // process.
        let button = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(""),
                Some(&target),
                Some(sel!(pressed:)),
                mtm,
            )
        };
        button.setTag(index as isize);
        button
    });

    // SAFETY: `agent:` is a method of the target that takes the button; a
    // thread-local keeps the target for the life of the process.
    let agent = unsafe {
        NSButton::buttonWithTitle_target_action(
            &NSString::from_str(AGENT_ADD),
            Some(&target),
            Some(sel!(agent:)),
            mtm,
        )
    };
    agent.setToolTip(Some(&NSString::from_str(AGENT_TIP)));
    agent.setHidden(true);

    let (lists, tables): (Vec<_>, Vec<_>) = made.into_iter().unzip();
    let lists: [Retained<NSScrollView>; LISTS] =
        lists.try_into().unwrap_or_else(|_| unreachable!());
    let tables: [Retained<NSTableView>; LISTS] =
        tables.try_into().unwrap_or_else(|_| unreachable!());
    let views: Vec<&NSView> = [
        &**heading as &NSView,
        &**text,
        &**search,
        &**search_state,
        &**limit_label,
        &**limit,
        &**preview,
        &**grip,
        &**preview_label,
        &**full,
        &**agent,
        &**totals,
        &**bar,
        &**status,
        &**log,
    ]
    .into_iter()
    .chain(lists.iter().map(|list| &***list as &NSView))
    .chain(buttons.iter().map(|button| &***button as &NSView))
    .collect();
    for view in views {
        content.addSubview(view);
    }
    Controls {
        window,
        heading,
        text,
        search,
        search_state,
        limit_label,
        limit,
        lists,
        tables,
        preview,
        preview_text,
        grip,
        preview_label,
        full,
        totals,
        bar,
        status,
        log,
        log_text,
        buttons,
        agent,
        timer: RefCell::new(None),
    }
}

fn system_font() -> Retained<NSFont> {
    NSFont::systemFontOfSize(NSFont::systemFontSize())
}

/// A text in the secondary colour that breaks into lines.
fn secondary_label(mtm: MainThreadMarker) -> Retained<NSTextField> {
    let label = NSTextField::wrappingLabelWithString(&NSString::from_str(""), mtm);
    label.setFont(Some(&system_font()));
    label.setTextColor(Some(&NSColor::secondaryLabelColor()));
    label
}

/// A box of text that the person reads, scrolls and selects.
fn text_box(
    mtm: MainThreadMarker,
    font: &NSFont,
) -> (Retained<NSScrollView>, Retained<NSTextView>) {
    let scroll = NSTextView::scrollableTextView(mtm);
    scroll.setBorderType(NSBorderType::BezelBorder);
    let text = scroll
        .documentView()
        .and_then(|view| view.downcast::<NSTextView>().ok())
        .unwrap_or_else(|| NSTextView::new(mtm));
    text.setEditable(false);
    text.setSelectable(true);
    text.setFont(Some(font));
    text.setTextContainerInset(NSSize::new(4.0, 6.0));
    (scroll, text)
}

/// The list of a step: a column of check boxes, then the columns of the
/// step, in a scroll view. Its tag is its place.
fn list_view(
    mtm: MainThreadMarker,
    target: &Target,
    list: usize,
) -> (Retained<NSScrollView>, Retained<NSTableView>) {
    let table = NSTableView::new(mtm);
    table.setTag(list as isize);
    table.setRowHeight(ROW_HEIGHT);
    table.setUsesAlternatingRowBackgroundColors(true);
    table.setAllowsMultipleSelection(false);
    table.setAllowsColumnReordering(false);
    table.setColumnAutoresizingStyle(
        NSTableViewColumnAutoresizingStyle::UniformColumnAutoresizingStyle,
    );
    let check = NSTableColumn::initWithIdentifier(
        NSTableColumn::alloc(mtm),
        &NSString::from_str(CHECK_COLUMN),
    );
    check.setTitle(&NSString::from_str(""));
    check.setWidth(22.0);
    check.setMinWidth(22.0);
    check.setMaxWidth(22.0);
    check.setResizingMask(NSTableColumnResizingOptions::empty());
    table.addTableColumn(&check);
    // The width of the list at the size the window opens with: the shares
    // of the columns are of it.
    let width = SIZE.0 - 2.0 * MARGIN - 40.0;
    for (index, (title, share, _)) in columns_of(list).iter().enumerate() {
        let column = NSTableColumn::initWithIdentifier(
            NSTableColumn::alloc(mtm),
            &NSString::from_str(&index.to_string()),
        );
        column.setTitle(&NSString::from_str(title));
        column.setWidth(width * f64::from(*share) / 100.0);
        column.setMinWidth(40.0);
        column.setResizingMask(
            NSTableColumnResizingOptions::AutoresizingMask
                | NSTableColumnResizingOptions::UserResizingMask,
        );
        table.addTableColumn(&column);
    }
    // SAFETY: the target answers for the rows and their views; a
    // thread-local keeps it for the life of the process, so the weak
    // references of the list stay good.
    unsafe {
        table.setDataSource(Some(ProtocolObject::from_ref(target)));
        table.setDelegate(Some(ProtocolObject::from_ref(target)));
        // A double-click opens the full view of the row.
        table.setTarget(Some(target));
        table.setDoubleAction(Some(sel!(opened:)));
    }
    let scroll = NSScrollView::new(mtm);
    scroll.setDocumentView(Some(&table));
    scroll.setHasVerticalScroller(true);
    scroll.setBorderType(NSBorderType::BezelBorder);
    (scroll, table)
}

/// The view of one cell of a list: the check box of its row, or a text
/// that ends in "…" when it does not fit.
fn cell_view(
    mtm: MainThreadMarker,
    table: &NSTableView,
    column: Option<&NSTableColumn>,
    row: NSInteger,
) -> Option<Retained<NSView>> {
    let list = usize::try_from(table.tag()).ok()?;
    let row = usize::try_from(row).ok()?;
    let id = column?.identifier().to_string();
    let (cells, checked) = ROWS.with_borrow(|rows| {
        let found = rows.get(list)?.get(row)?;
        Some((found.cells.clone(), found.checked))
    })?;
    if id == CHECK_COLUMN {
        let target = target(mtm);
        // SAFETY: `checked:` is a method of the target that takes the box;
        // a thread-local keeps the target for the life of the process.
        let check = unsafe {
            NSButton::checkboxWithTitle_target_action(
                &NSString::from_str(""),
                Some(&target),
                Some(sel!(checked:)),
                mtm,
            )
        };
        check.setTag(list as isize * ROWS_PER_LIST + row as isize);
        check.setState(if checked {
            NSControlStateValueOn
        } else {
            NSControlStateValueOff
        });
        return Some(Retained::into_super(Retained::into_super(check)));
    }
    let index: usize = id.parse().ok()?;
    let text = cells.get(index)?;
    let label = NSTextField::labelWithString(&NSString::from_str(text), mtm);
    label.setFont(Some(&system_font()));
    label.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
    label.setToolTip(Some(&NSString::from_str(text)));
    if columns_of(list).get(index).is_some_and(|column| column.2) {
        label.setAlignment(NSTextAlignment::Right);
    }
    Some(Retained::into_super(Retained::into_super(label)))
}

/// Shows the views of the step, with its texts, and lays them out.
fn render() {
    let Some(controls) = controls() else {
        return;
    };
    let Some(view) = with_wizard(|wizard| wizard.view()) else {
        return;
    };
    let choosing = view.choosing();
    let projects = view.step == Step::Projects;
    controls
        .heading
        .setStringValue(&NSString::from_str(&view.heading));
    controls
        .text
        .setStringValue(&NSString::from_str(&view.text));
    controls.text.setHidden(view.text.is_empty());
    controls.search.setHidden(!choosing);
    controls.search.setEnabled(view.has_rows);
    controls
        .search_state
        .setStringValue(&NSString::from_str(&view.search_state));
    controls.search_state.setHidden(!choosing);
    controls.limit_label.setHidden(!projects);
    controls.limit.setHidden(!projects);
    controls.limit.setEnabled(view.has_rows);
    let shown = list_of(view.step).filter(|_| !projects || view.has_rows);
    for (list, scroll) in controls.lists.iter().enumerate() {
        scroll.setHidden(shown != Some(list));
    }
    controls.preview.setHidden(!view.preview);
    controls.grip.setHidden(!view.preview);
    controls.preview_label.setHidden(!view.preview);
    controls.full.setHidden(!view.preview);
    controls
        .totals
        .setStringValue(&NSString::from_str(&view.totals));
    controls.totals.setHidden(!choosing);
    controls.bar.setHidden(choosing);
    controls
        .status
        .setStringValue(&NSString::from_str(&view.status));
    controls.status.setHidden(choosing);
    controls.log.setHidden(!view.log);
    for (index, button) in controls.buttons.iter().enumerate() {
        match &view.buttons[index] {
            Some(label) => {
                button.setTitle(&NSString::from_str(label));
                button.setHidden(false);
            }
            None => button.setHidden(true),
        }
    }
    let agent = AGENT.with_borrow(Clone::clone);
    match agent.label().filter(|_| choosing) {
        Some(label) => {
            controls.agent.setTitle(&NSString::from_str(label));
            controls.agent.setEnabled(agent.works());
            controls.agent.setHidden(false);
        }
        None => controls.agent.setHidden(true),
    }
    controls.buttons[NEXT].setEnabled(view.next_works());
    controls.buttons[CANCEL].setEnabled(!view.stopping());
    // Esc is Cancel while the person chooses; during the upload the close
    // box closes the window, and only a click on Stop stops it.
    let escape = if choosing { "\u{1b}" } else { "" };
    controls.buttons[CANCEL].setKeyEquivalent(&NSString::from_str(escape));
    lay_out(&controls, &view);
}

/// Places every view of the step in the window as it is now: the heading
/// and the text at the top, the row of the search, the list in the room
/// that is left with the preview under it, the totals, and the buttons at
/// the bottom, three on the left and three on the right. The upload has
/// its bar, its status and its lines in place of the list.
fn lay_out(controls: &Controls, view: &StepView) {
    let Some(content) = controls.window.contentView() else {
        return;
    };
    let size = content.frame().size;
    let inner = (size.width - 2.0 * MARGIN).max(100.0);
    let x = MARGIN;
    let place = |view: &NSView, x: f64, y: f64, width: f64, height: f64| {
        view.setFrame(NSRect::new(
            NSPoint::new(x, y),
            NSSize::new(width.max(0.0), height.max(0.0)),
        ));
    };
    let mut top = MARGIN;
    // Add to Claude Code, at the right of the heading.
    let mut heading_width = inner;
    if !controls.agent.isHidden() {
        let agent = controls.agent.fittingSize();
        let width = agent.width.max(BUTTON_MIN_WIDTH);
        place(
            &controls.agent,
            x + inner - width,
            top - 4.0,
            width,
            agent.height,
        );
        heading_width = (inner - width - BUTTON_GAP).max(100.0);
    }
    let height = text_height(&controls.heading, heading_width);
    place(&controls.heading, x, top, heading_width, height);
    top += height.max(controls.agent.fittingSize().height - 4.0) + 8.0;
    if !view.text.is_empty() {
        let height = text_height(&controls.text, inner);
        place(&controls.text, x, top, inner, height);
        top += height + 12.0;
    }

    // The buttons, at the bottom, on the edges of the text: AppKit draws a
    // push button to the edges of its frame.
    let button_height = controls.buttons[NEXT].fittingSize().height;
    let button_top = size.height - MARGIN - button_height;
    let width_of = |button: &NSButton| button.fittingSize().width.max(BUTTON_MIN_WIDTH);
    let mut left = x;
    for index in LEFT {
        let button = &controls.buttons[index];
        if !button.isHidden() {
            let width = width_of(button);
            place(button, left, button_top, width, button_height);
            left += width + BUTTON_GAP;
        }
    }
    let mut right = x + inner;
    for index in RIGHT.into_iter().rev() {
        let button = &controls.buttons[index];
        if !button.isHidden() {
            let width = width_of(button);
            right -= width;
            place(button, right, button_top, width, button_height);
            right -= BUTTON_GAP;
        }
    }
    let mut bottom = button_top - SECTION_GAP;

    if !view.choosing() {
        place(&controls.bar, x, top, inner, 20.0);
        top += 28.0;
        let height = text_height(&controls.status, inner);
        place(&controls.status, x, top, inner, height);
        top += height + 10.0;
        place(&controls.log, x, top, inner, bottom - top);
        return;
    }

    // The row of the search: the field, its state, and on the first step
    // the choice of how many sessions to propose at the right edge.
    let field = (inner * 0.45).clamp(220.0, 420.0);
    place(&controls.search, x, top, field, FIELD_HEIGHT);
    let mut state_end = x + inner;
    if !controls.limit.isHidden() {
        let width = controls.limit.fittingSize().width.max(180.0);
        let limit_x = x + inner - width;
        place(
            &controls.limit,
            limit_x,
            top - 1.0,
            width,
            FIELD_HEIGHT + 2.0,
        );
        let label = controls.limit_label.fittingSize().width;
        let label_x = limit_x - 8.0 - label;
        place(
            &controls.limit_label,
            label_x,
            top + 3.0,
            label,
            FIELD_HEIGHT - 4.0,
        );
        state_end = label_x - 12.0;
    }
    let state_x = x + field + 12.0;
    place(
        &controls.search_state,
        state_x,
        top + 3.0,
        state_end - state_x,
        FIELD_HEIGHT - 4.0,
    );
    top += FIELD_HEIGHT + 12.0;

    let height = text_height(&controls.totals, inner);
    place(&controls.totals, x, bottom - height, inner, height);
    bottom -= height + 12.0;

    let room = (bottom - top).max(60.0);
    let preview = if view.preview {
        let default = (room * PREVIEW_SHARE).clamp(PREVIEW_HEIGHT.0, PREVIEW_HEIGHT.1);
        let most = (room - GRIP - PREVIEW_HEADER - LEAST_PANE).max(LEAST_PANE);
        PREVIEW
            .get()
            .unwrap_or(default)
            .clamp(LEAST_PANE.min(most), most)
    } else {
        0.0
    };
    let list = if view.preview {
        room - preview - GRIP - PREVIEW_HEADER
    } else {
        room
    };
    if let Some(index) = list_of(view.step) {
        place(&controls.lists[index], x, top, inner, list);
    }
    if view.preview {
        PLACED_PREVIEW.set(preview);
        place(&controls.grip, x, top + list, inner, GRIP);
        // The row over the preview: its name, and Full view at its end.
        let header = top + list + GRIP;
        let full = controls.full.fittingSize();
        place(
            &controls.full,
            x + inner - full.width,
            header + (PREVIEW_HEADER - 4.0 - full.height) / 2.0,
            full.width,
            full.height,
        );
        let label = controls.preview_label.fittingSize();
        place(
            &controls.preview_label,
            x + 2.0,
            header + (PREVIEW_HEADER - 4.0 - label.height) / 2.0,
            label.width,
            label.height,
        );
        place(
            &controls.preview,
            x,
            header + PREVIEW_HEADER,
            inner,
            preview,
        );
        if let Some(window) = controls.grip.window() {
            window.invalidateCursorRectsForView(&controls.grip);
        }
    }
}

/// The height of a text that breaks into lines at `width`; 0 with no text.
fn text_height(field: &NSTextField, width: f64) -> f64 {
    if field.stringValue().length() == 0 {
        return 0.0;
    }
    field.setPreferredMaxLayoutWidth(width);
    field
        .cell()
        .map_or(18.0, |cell| {
            cell.cellSizeForBounds(NSRect::new(
                NSPoint::new(0.0, 0.0),
                NSSize::new(width, 10_000.0),
            ))
            .height
        })
        .ceil()
}

/// Puts the rows of the list of the step in it; on the steps with the
/// preview, the first row is selected so that it shows something.
fn fill() {
    let Some(controls) = controls() else {
        return;
    };
    let Some((step, rows)) = with_wizard(|wizard| (wizard.step, wizard.rows())) else {
        return;
    };
    let Some(list) = list_of(step) else {
        return;
    };
    let count = rows.len();
    ROWS.with_borrow_mut(|all| all[list] = rows);
    let table = &controls.tables[list];
    table.reloadData();
    if step == Step::Projects {
        return;
    }
    if count == 0 {
        start_preview(None);
        return;
    }
    table.selectRowIndexes_byExtendingSelection(&NSIndexSet::indexSetWithIndex(0), false);
    table.scrollRowToVisible(0);
    // The selection may not have changed: the preview starts here too.
    start_preview(Some(0));
}

/// The read of the sessions ended: the lists show them.
fn loaded(read: Result<crate::sessions::Review, String>) {
    let Some(limit) = with_wizard(|wizard| {
        wizard.loaded(read);
        wizard.limit_index()
    }) else {
        return;
    };
    let Some(controls) = controls() else {
        return;
    };
    if let Some(limit) = limit {
        controls.limit.selectItemAtIndex(limit as isize);
    }
    fill();
    render();
    let focus: &NSView = if limit.is_some() {
        &controls.tables[0]
    } else {
        &controls.buttons[CANCEL]
    };
    controls.window.makeFirstResponder(Some(focus));
}

/// Add to Claude Code: adds the MCP server off this thread, then says how
/// it went.
fn add_to_claude_code() {
    if !AGENT.with_borrow(AgentButton::works) {
        return;
    }
    let Some(home) = std::env::home_dir() else {
        return;
    };
    AGENT.set(AgentButton::Adding);
    render();
    add_agent(home, |state, text, failed| {
        on_main(move || {
            AGENT.set(state);
            render();
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let alert = NSAlert::new(mtm);
            alert.setMessageText(&NSString::from_str(if failed {
                "Claude Code did not get the MCP server"
            } else {
                "Claude Code can help you choose"
            }));
            alert.setInformativeText(&NSString::from_str(&text));
            if failed {
                alert.setAlertStyle(NSAlertStyle::Warning);
            }
            alert.addButtonWithTitle(&NSString::from_str("OK"));
            to_front(mtm);
            alert.runModal();
        });
    });
}

/// A button of the wizard.
fn pressed(index: usize) {
    let Some(controls) = controls() else {
        return;
    };
    match index {
        SELECT_ALL | SELECT_NONE | LEAVE_OUT => {
            with_wizard(|wizard| wizard.change_all(index));
            fill();
        }
        BACK => {
            if let Some(field) = with_wizard(Wizard::back).flatten() {
                set_field(&controls, &field);
            }
            fill();
            focus_list(&controls);
        }
        NEXT => {
            let query = controls.search.stringValue().to_string();
            if let Some(field) = with_wizard(|wizard| wizard.next(&query)).flatten() {
                set_field(&controls, &field);
            }
            if with_wizard(|wizard| wizard.step) == Some(Step::Upload) {
                if let Some(mtm) = MainThreadMarker::new() {
                    start_upload(mtm, &controls);
                }
                controls
                    .window
                    .makeFirstResponder(Some(&controls.buttons[CANCEL]));
            } else {
                fill();
                focus_list(&controls);
            }
        }
        // Stop stops the upload and the window stays; else it closes.
        CANCEL if with_wizard(|wizard| wizard.cancel()) != Some(Pressed::Stopping) => {
            controls.window.close();
            return;
        }
        _ => {}
    }
    render();
}

fn focus_list(controls: &Controls) {
    let step = with_wizard(|wizard| wizard.step);
    if let Some(list) = step.and_then(list_of) {
        controls
            .window
            .makeFirstResponder(Some(&controls.tables[list]));
    }
}

/// The search field with a text and a cue, set by the window.
fn set_field(controls: &Controls, field: &Field) {
    controls
        .search
        .setStringValue(&NSString::from_str(&field.text));
    controls
        .search
        .setPlaceholderString(Some(&NSString::from_str(field.cue)));
}

/// The check box of a row of the list of the step: the review follows. A
/// session that uploads now keeps its box.
fn checked(sender: &NSButton) {
    let tag = sender.tag();
    let (list, row) = (tag / ROWS_PER_LIST, tag % ROWS_PER_LIST);
    let (Ok(list), Ok(row)) = (usize::try_from(list), usize::try_from(row)) else {
        return;
    };
    let on = sender.state() == NSControlStateValueOn;
    let after = with_wizard(|wizard| {
        (list_of(wizard.step) == Some(list))
            .then(|| wizard.set_checked(row, on))
            .flatten()
    })
    .flatten();
    let Some(after) = after else {
        return;
    };
    ROWS.with_borrow_mut(|rows| {
        if let Some(found) = rows[list].get_mut(row) {
            found.checked = after.checked;
            if let Some(state) = after.state {
                found.cells[SESSION_STATE_COLUMN] = state.to_owned();
            }
        }
    });
    if after.checked != on {
        sender.setState(if after.checked {
            NSControlStateValueOn
        } else {
            NSControlStateValueOff
        });
    }
    if after.state.is_some()
        && let Some(controls) = controls()
    {
        let table = &controls.tables[list];
        let columns = table.tableColumns().count();
        table.reloadDataForRowIndexes_columnIndexes(
            &NSIndexSet::indexSetWithIndex(row),
            &NSIndexSet::indexSetWithIndexesInRange(NSRange::new(0, columns)),
        );
    }
    render();
}

/// Searches for the words of the field: off this thread for the sessions,
/// at once for the files of the third step.
fn search(query: &str) {
    let Some(start) = with_wizard(|wizard| wizard.search(query)) else {
        return;
    };
    match start {
        SearchStart::Same => return,
        SearchStart::Done => fill(),
        SearchStart::Started(SearchRun { number, job, stop }) => {
            std::thread::spawn(move || {
                if let Some(result) = job.run(&stop) {
                    on_main(move || searched(number, result));
                }
            });
        }
    }
    render();
}

/// A search ended: the list shows what it found, when it is the last one.
fn searched(number: usize, result: SearchResult) {
    if with_wizard(|wizard| wizard.searched(number, result)) == Some(true) {
        fill();
        render();
    }
}

/// The selected row of a list changed: the preview follows it.
fn selection_changed(table: &NSTableView) {
    let step = with_wizard(|wizard| wizard.step);
    let list = usize::try_from(table.tag()).ok();
    if step.and_then(list_of) != list || step == Some(Step::Projects) {
        return;
    }
    start_preview(usize::try_from(table.selectedRow()).ok());
}

/// Shows what the selected session or file holds: a file at once, a
/// session once it is read off this thread.
fn start_preview(item: Option<usize>) {
    let Some(start) = with_wizard(|wizard| wizard.preview(item)) else {
        return;
    };
    show_preview(&start.parts);
    if let Some(PreviewRun { number, job, stop }) = start.run {
        std::thread::spawn(move || {
            if let Some(preview) = job.run(&stop) {
                on_main(move || previewed(number, &preview));
            }
        });
    }
}

fn previewed(number: usize, preview: &Preview) {
    if let Some(parts) = with_wizard(|wizard| wizard.previewed(number, preview)).flatten() {
        show_preview(&parts);
    }
}

/// The text of the preview: who wrote each place and when, its text, the
/// words of the search marked, and the notes in the secondary colour.
fn show_preview(parts: &[(String, PreviewLook)]) {
    let Some(controls) = controls() else {
        return;
    };
    let (text, _) = attributed(parts, NSFont::systemFontSize());
    // SAFETY: the text view of the window has its storage; it is changed
    // on the main thread.
    if let Some(storage) = unsafe { controls.preview_text.textStorage() } {
        storage.setAttributedString(&text);
    }
    controls
        .preview_text
        .scrollRangeToVisible(NSRange::new(0, 0));
}

/// The parts of a preview as a text in `size`, and the ranges of the words
/// of the search in it.
fn attributed(
    parts: &[(String, PreviewLook)],
    size: f64,
) -> (Retained<NSMutableAttributedString>, Vec<NSRange>) {
    let text = NSMutableAttributedString::new();
    let mut marks = Vec::new();
    for (part, look) in parts {
        let (font, colour, background) = match look {
            PreviewLook::Label => (
                NSFont::boldSystemFontOfSize(size - 2.0),
                NSColor::secondaryLabelColor(),
                None,
            ),
            PreviewLook::Text => (NSFont::systemFontOfSize(size), NSColor::labelColor(), None),
            PreviewLook::Mark => (
                NSFont::boldSystemFontOfSize(size),
                NSColor::blackColor(),
                Some(NSColor::findHighlightColor()),
            ),
            PreviewLook::Note => (
                NSFont::systemFontOfSize(size),
                NSColor::secondaryLabelColor(),
                None,
            ),
        };
        let at = text.length();
        append(&text, part, &font, &colour, background.as_deref());
        if *look == PreviewLook::Mark {
            marks.push(NSRange::new(at, text.length() - at));
        }
    }
    (text, marks)
}

/// Adds `text` in `font` and `colour`, on `background`, to `string`.
fn append(
    string: &NSMutableAttributedString,
    text: &str,
    font: &NSFont,
    colour: &NSColor,
    background: Option<&NSColor>,
) {
    let mut keys: Vec<&NSAttributedStringKey> = Vec::new();
    let mut values: Vec<&AnyObject> = Vec::new();
    // SAFETY: the keys are the constants of AppKit, each with a value of
    // its type: a font and colours.
    unsafe {
        keys.push(objc2_app_kit::NSFontAttributeName);
        values.push(font);
        keys.push(objc2_app_kit::NSForegroundColorAttributeName);
        values.push(colour);
        if let Some(background) = background {
            keys.push(objc2_app_kit::NSBackgroundColorAttributeName);
            values.push(background);
        }
    }
    let attributes = NSDictionary::from_slices(&keys, &values);
    // SAFETY: the attributes are the ones above, with values of their
    // types.
    let part = unsafe {
        NSAttributedString::initWithString_attributes(
            NSAttributedString::alloc(),
            &NSString::from_str(text),
            Some(&attributes),
        )
    };
    string.appendAttributedString(&part);
}

/// The last step starts: the bar moves until the upload says how far it is,
/// and reads its progress on a timer.
fn start_upload(mtm: MainThreadMarker, controls: &Controls) {
    controls.bar.setIndeterminate(true);
    // SAFETY: the bar of the window, on the main thread.
    unsafe { controls.bar.startAnimation(None) };
    let target = target(mtm);
    // SAFETY: the target has the method `tick:` with one `NSTimer`
    // argument, and the timer keeps a strong reference to its target. The
    // run loop keeps the timer until it is stopped.
    let timer = unsafe {
        NSTimer::scheduledTimerWithTimeInterval_target_selector_userInfo_repeats(
            TICK,
            &target,
            sel!(tick:),
            None,
            true,
        )
    };
    if let Some(before) = controls.timer.replace(Some(timer)) {
        before.invalidate();
    }
}

fn stop_timer(controls: &Controls) {
    if let Some(timer) = controls.timer.take() {
        timer.invalidate();
    }
}

/// The bar and the status of the upload, from its progress now. An upload
/// from a terminal ends here: when its progress says it no longer runs.
fn tick() {
    let Some(tick) = with_wizard(|wizard| wizard.tick()) else {
        return;
    };
    if tick.ended {
        return upload_changed();
    }
    if let (Some(fraction), Some(controls)) = (tick.fraction, controls()) {
        // SAFETY: the bar of the window, on the main thread.
        unsafe { controls.bar.stopAnimation(None) };
        controls.bar.setIndeterminate(false);
        controls.bar.setDoubleValue(fraction);
    }
    render();
}

/// The upload printed lines, or ended: the box of its lines and its status
/// follow.
fn upload_changed() {
    let Some(controls) = controls() else {
        return;
    };
    let Some((lines, ended)) = with_wizard(|wizard| (wizard.new_lines(), wizard.ended())) else {
        return;
    };
    if let Some(lines) = lines {
        controls.log_text.setString(&NSString::from_str(&lines));
        controls
            .log_text
            .scrollRangeToVisible(NSRange::new(lines.encode_utf16().count(), 0));
    }
    if let Some(done) = ended {
        stop_timer(&controls);
        // SAFETY: the bar of the window, on the main thread.
        unsafe { controls.bar.stopAnimation(None) };
        controls.bar.setIndeterminate(false);
        if done {
            controls.bar.setDoubleValue(1.0);
        }
    }
    render();
}

/// Opens the full view of a row: the one double-clicked in `table`, or
/// the selected row of the list of the step.
fn full(clicked: Option<(&NSTableView, usize)>) {
    let (Some(controls), Some(mtm)) = (controls(), MainThreadMarker::new()) else {
        return;
    };
    let Some(list) = with_wizard(|wizard| wizard.step).and_then(list_of) else {
        return;
    };
    let row = match clicked {
        Some((table, row)) if usize::try_from(table.tag()).ok() == Some(list) => row,
        Some(_) => return,
        None => match usize::try_from(controls.tables[list].selectedRow()) {
            Ok(row) => row,
            Err(_) => return,
        },
    };
    open_full_view(mtm, row);
}

/// Gives the app a main menu with the keys of the Edit menu, once: with no
/// menu bar, AppKit has nothing that copies, pastes or finds on ⌘C, ⌘V or
/// ⌘F. The menu does not show.
fn edit_keys(mtm: MainThreadMarker) {
    let app = NSApplication::sharedApplication(mtm);
    if app.mainMenu().is_some() {
        return;
    }
    let command = objc2_app_kit::NSEventModifierFlags::Command;
    let shift = objc2_app_kit::NSEventModifierFlags::Shift;
    let find = |action: objc2_app_kit::NSFindPanelAction| action.0 as isize;
    let items: [(&str, Sel, &str, _, isize); 10] = [
        ("Undo", sel!(undo:), "z", command, 0),
        ("Redo", sel!(redo:), "z", command | shift, 0),
        ("Cut", sel!(cut:), "x", command, 0),
        ("Copy", sel!(copy:), "c", command, 0),
        ("Paste", sel!(paste:), "v", command, 0),
        ("Select All", sel!(selectAll:), "a", command, 0),
        (
            "Find…",
            sel!(performFindPanelAction:),
            "f",
            command,
            find(objc2_app_kit::NSFindPanelAction::ShowFindPanel),
        ),
        (
            "Find Next",
            sel!(performFindPanelAction:),
            "g",
            command,
            find(objc2_app_kit::NSFindPanelAction::Next),
        ),
        (
            "Find Previous",
            sel!(performFindPanelAction:),
            "g",
            command | shift,
            find(objc2_app_kit::NSFindPanelAction::Previous),
        ),
        ("Close", sel!(performClose:), "w", command, 0),
    ];
    let edit = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("Edit"));
    for (title, action, key, modifiers, tag) in items {
        // SAFETY: each action is a standard one of AppKit, sent along the
        // responder chain to the view that has it.
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str(title),
                Some(action),
                &NSString::from_str(key),
            )
        };
        item.setKeyEquivalentModifierMask(modifiers);
        item.setTag(tag);
        edit.addItem(&item);
    }
    let main = NSMenu::new(mtm);
    let top = NSMenuItem::new(mtm);
    top.setSubmenu(Some(&edit));
    main.addItem(&top);
    app.setMainMenu(Some(&main));
}

/// The window closed: an upload goes on, and a tray action that waits for
/// the review stops waiting. The window is let go once AppKit is done with
/// its close.
fn closed() {
    let Some(controls) = CONTROLS.take() else {
        return;
    };
    close_full_view();
    stop_timer(&controls);
    if let Some(mut wizard) = WIZARD.take() {
        wizard.closed();
    }
    ROWS.with_borrow_mut(|rows| rows.iter_mut().for_each(Vec::clear));
    for table in &controls.tables {
        table.reloadData();
    }
    controls.window.setDelegate(None);
    CLOSING.set(Some(Retained::clone(&controls.window)));
    on_main(|| CLOSING.set(None));
}
