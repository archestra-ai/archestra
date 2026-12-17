//! The hosts window, laid out as a list of System Settings: the hosts in
//! one rounded group, a hairline between two of them. A row has the sign
//! of its host (its state in words is the tooltip of the sign), its name
//! over its address, and on the right a trash button that removes it. A
//! click on the name edits it in place: Return or a click elsewhere keeps
//! the new name, Esc puts the old one back. A host connects and
//! disconnects from its line in the menu, not here. Under the group, where
//! a new host comes from on the left and "Done" on the right. With no host
//! the group says so. It draws [`HostsView`], which it reads again on the
//! timer of the item while it is open, and after each rename or removal.
//!
//! One window, made once and kept: closing it only hides it. It lives on
//! the main thread, as all of AppKit; a rename and a removal run on a
//! worker, as the lines of the menu do.

use std::cell::{Cell, RefCell};
use std::sync::Arc;

use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, ProtocolObject, Sel};
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSBox, NSBoxType, NSButton, NSColor, NSControl,
    NSControlSize, NSControlTextEditingDelegate, NSEventType, NSFont, NSImage,
    NSImageSymbolConfiguration, NSImageView, NSLayoutAttribute, NSLayoutConstraintOrientation,
    NSLineBreakMode, NSStackView, NSStackViewGravity, NSTextAlignment, NSTextField,
    NSTextFieldDelegate, NSTextView, NSTitlePosition, NSUserInterfaceLayoutOrientation, NSView,
    NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{
    NSEdgeInsets, NSNotification, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};

use super::{Shared, line_picture, lock, to_front, work};
use crate::tray::actions;
use crate::tray::model::{self, Action, HostRow, HostsView, Icon};
use crate::tray::snapshot;

/// The width of the group of hosts, in points.
const WIDTH: f64 = 480.0;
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

/// The window, once it was shown.
struct Open {
    shared: Arc<Shared>,
    window: Retained<NSWindow>,
    /// What it shows now. The tag of the name and of the trash button of a
    /// row is the place of its host in `view.hosts`.
    view: Option<HostsView>,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
    /// The tag of the name that is being edited: the window is not laid
    /// out again until the edit ends, which would take the text from under
    /// the person.
    static EDITING: Cell<Option<isize>> = const { Cell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: the buttons and the fields call it on the main
    //   thread only.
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
    }

    unsafe impl NSObjectProtocol for Target {}

    unsafe impl NSControlTextEditingDelegate for Target {
        #[unsafe(method(controlTextDidBeginEditing:))]
        fn began(&self, notification: &NSNotification) {
            EDITING.set(field(notification).map(|field| field.tag()));
        }

        #[unsafe(method(controlTextDidEndEditing:))]
        fn ended(&self, notification: &NSNotification) {
            EDITING.set(None);
            if let Some(field) = field(notification) {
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
    let content = content(mtm, &view);
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.view = Some(view);
        }
    });
    let mut size = content.fittingSize();
    // Never narrower than a row with the margin on each side: the fitting
    // size alone can leave out the margin on the right, and "Done" then
    // touches the edge of the window.
    size.width = size.width.max(WIDTH + 2.0 * MARGIN);
    window.setContentView(Some(&content));
    let before = window.frame();
    let mut frame = window.frameRectForContentRect(NSRect::new(NSPoint::new(0.0, 0.0), size));
    frame.origin.x = before.origin.x;
    frame.origin.y = before.origin.y + before.size.height - frame.size.height;
    window.setFrame_display(frame, true);
}

/// The note when the hosts cannot be read, the group of hosts, then the
/// footer.
fn content(mtm: MainThreadMarker, view: &HostsView) -> Retained<NSView> {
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
            let rows: Vec<Retained<NSView>> = view
                .hosts
                .iter()
                .enumerate()
                .map(|(index, host)| host_row(mtm, host, index as isize, view.busy))
                .collect();
            stack.addArrangedSubview(&group(mtm, &rows));
        }
    }
    stack.addArrangedSubview(&footer(mtm, !view.empty));
    Retained::into_super(stack)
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
        pin(&view, &group);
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
/// and the trash button on the right. While a run is in work the name
/// cannot be edited and the button does nothing.
fn host_row(mtm: MainThreadMarker, host: &HostRow, index: isize, busy: bool) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(ROW_SPACING);
    row.setEdgeInsets(NSEdgeInsets {
        top: ROW_INSET_Y,
        left: ROW_INSET_X,
        bottom: ROW_INSET_Y,
        right: ROW_INSET_X - 4.0,
    });
    if let Some(picture) = line_picture(Icon::sign(host.sign)) {
        let picture = NSImageView::imageViewWithImage(&picture, mtm);
        picture.setToolTip(Some(&NSString::from_str(host.state)));
        row.addView_inGravity(&picture, NSStackViewGravity::Leading);
    }
    let name = name_field(mtm, host, index, !busy);
    let address = label(
        mtm,
        &host.address,
        &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
        Some(&NSColor::secondaryLabelColor()),
    );
    address.setLineBreakMode(NSLineBreakMode::ByTruncatingMiddle);
    address.setToolTip(Some(&NSString::from_str(&host.address)));
    let names = vertical(mtm, 2.0);
    names.addArrangedSubview(&name);
    names.addArrangedSubview(&address);
    // The texts give way to the trash button: a long address shortens in
    // its middle, a long name at its end.
    for view in [&*name, &*address] {
        view.setContentCompressionResistancePriority_forOrientation(
            1.0,
            NSLayoutConstraintOrientation::Horizontal,
        );
    }
    names.setContentCompressionResistancePriority_forOrientation(
        1.0,
        NSLayoutConstraintOrientation::Horizontal,
    );
    row.addView_inGravity(&names, NSStackViewGravity::Leading);
    let trash = trash_button(mtm, host, index, !busy);
    row.addView_inGravity(&trash, NSStackViewGravity::Trailing);
    full_width(&row, WIDTH);
    Retained::into_super(row)
}

/// The name of a host, which a click edits in place.
fn name_field(
    mtm: MainThreadMarker,
    host: &HostRow,
    index: isize,
    enabled: bool,
) -> Retained<NSTextField> {
    let field = NSTextField::textFieldWithString(&NSString::from_str(&host.shown), mtm);
    field.setFont(Some(&NSFont::systemFontOfSize_weight(
        NSFont::systemFontSize(),
        MEDIUM,
    )));
    field.setBordered(false);
    field.setBezeled(false);
    field.setDrawsBackground(false);
    field.setEditable(enabled);
    field.setSelectable(enabled);
    field.setUsesSingleLineMode(true);
    field.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
    field.setTag(index);
    field.setToolTip(Some(&NSString::from_str("Click to rename")));
    let target = target(mtm);
    // SAFETY: the target lives for the life of the process, longer than
    // the field, which only keeps a weak reference to it.
    unsafe { field.setDelegate(Some(ProtocolObject::from_ref(&*target))) };
    field
}

/// The trash button of the host at `index`: a click removes it, with no
/// question, as "Remove" did.
fn trash_button(
    mtm: MainThreadMarker,
    host: &HostRow,
    index: isize,
    enabled: bool,
) -> Retained<NSButton> {
    let target = target(mtm);
    let description = format!("Remove {}", host.shown);
    // SAFETY: `remove:` is a method of the target that takes the button;
    // a thread-local keeps the target for the life of the process.
    let control = unsafe {
        match symbol("trash", 14.0, &description) {
            Some(image) => NSButton::buttonWithImage_target_action(
                &image,
                Some(&target),
                Some(sel!(remove:)),
                mtm,
            ),
            None => NSButton::buttonWithTitle_target_action(
                &NSString::from_str("Remove"),
                Some(&target),
                Some(sel!(remove:)),
                mtm,
            ),
        }
    };
    control.setBordered(false);
    control.setContentTintColor(Some(&NSColor::secondaryLabelColor()));
    control.setToolTip(Some(&NSString::from_str(&description)));
    control.setTag(index);
    control.setEnabled(enabled);
    control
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

/// `view` covers `holder`.
fn pin(view: &NSView, holder: &NSView) {
    for (one, other) in [
        (view.leadingAnchor(), holder.leadingAnchor()),
        (view.trailingAnchor(), holder.trailingAnchor()),
    ] {
        one.constraintEqualToAnchor(&other).setActive(true);
    }
    for (one, other) in [
        (view.topAnchor(), holder.topAnchor()),
        (view.bottomAnchor(), holder.bottomAnchor()),
    ] {
        one.constraintEqualToAnchor(&other).setActive(true);
    }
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
    let (Some(host), Some((shared, _))) = (host(tag), open()) else {
        return;
    };
    work(&shared, move |seams| actions::perform(&host.remove, seams));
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
    window.close();
}
