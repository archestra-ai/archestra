//! The hosts window, laid out as a list of System Settings: the hosts in
//! one rounded group, a hairline between two of them. A row has the sign
//! of its host, its name over its state and its address, and on the right
//! "Connect" or "Disconnect" and a "More" button with "Rename…" and
//! "Remove" in its menu: the one action that changes a host for good is
//! one click away from the others, not beside them. Under the group,
//! "Add from profile…" on the left and "Done" on the right. With no host
//! the group says so, and where a profile comes from. It draws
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
    NSBackingStoreType, NSBox, NSBoxType, NSButton, NSCellImagePosition, NSColor, NSControlSize,
    NSFont, NSImage, NSImageSymbolConfiguration, NSImageView, NSLayoutAttribute,
    NSLayoutConstraintOrientation, NSLineBreakMode, NSMenu, NSMenuItem, NSStackView,
    NSStackViewGravity, NSTextAlignment, NSTextField, NSTitlePosition,
    NSUserInterfaceLayoutOrientation, NSView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{NSEdgeInsets, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString};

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
/// "Connect" and "Disconnect" have this width, so that they stand in a
/// column.
const TOGGLE_WIDTH: f64 = 92.0;
/// The tag of "Done". The tag of any other button is its place in
/// [`Open::actions`], and that of a "More" button its place in
/// [`Open::menus`].
const DONE: isize = -1;

/// The window, once it was shown.
struct Open {
    shared: Arc<Shared>,
    window: Retained<NSWindow>,
    /// What it shows now.
    view: Option<HostsView>,
    /// The actions of its buttons, by their tags.
    actions: Vec<Action>,
    /// "Rename…" and "Remove" of each row, by the tag of its "More"
    /// button.
    menus: Vec<[Action; 2]>,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
    /// The actions of the "More" menu that is open, by the tags of its
    /// lines. The menu keeps its own: the window may be laid out again
    /// while it is open, and a host that came or went must not move
    /// "Remove" to another host.
    static MENU: RefCell<Vec<Action>> = const { RefCell::new(Vec::new()) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: the buttons and the menus call it on the main
    //   thread only.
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

        /// A click on a "More" button: its menu opens under it.
        #[unsafe(method(more:))]
        fn more(&self, sender: &NSButton) {
            more(sender);
        }

        /// A line of a "More" menu.
        #[unsafe(method(chose:))]
        fn chose(&self, sender: &NSMenuItem) {
            chose(sender.tag());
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
                    menus: Vec::new(),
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
    let mut tags = Tags::default();
    let content = content(mtm, &view, &mut tags);
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.view = Some(view);
            open.actions = tags.actions;
            open.menus = tags.menus;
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

/// The actions of a window being laid out, by the tags that its buttons
/// get.
#[derive(Default)]
struct Tags {
    actions: Vec<Action>,
    menus: Vec<[Action; 2]>,
}

impl Tags {
    fn add(&mut self, action: &Action) -> isize {
        self.actions.push(action.clone());
        self.actions.len() as isize - 1
    }
}

/// The note when the hosts cannot be read, the group of hosts, then the
/// buttons of the window.
fn content(mtm: MainThreadMarker, view: &HostsView, tags: &mut Tags) -> Retained<NSView> {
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
                .map(|host| host_row(mtm, host, view.busy, tags))
                .collect();
            stack.addArrangedSubview(&group(mtm, &rows));
        }
    }
    stack.addArrangedSubview(&footer(mtm, view.busy, tags));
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

/// The row of a host: its sign, its name over its state and its address,
/// and on the right "Connect" or "Disconnect" and "More". While a run is in
/// work its buttons do nothing.
fn host_row(
    mtm: MainThreadMarker,
    host: &HostRow,
    busy: bool,
    tags: &mut Tags,
) -> Retained<NSView> {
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
        row.addView_inGravity(&picture, NSStackViewGravity::Leading);
    }
    let name = label(
        mtm,
        &host.shown,
        &NSFont::systemFontOfSize_weight(NSFont::systemFontSize(), MEDIUM),
        None,
    );
    name.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
    let detail = label(
        mtm,
        &format!("{} · {}", host.state, host.address),
        &NSFont::systemFontOfSize(NSFont::smallSystemFontSize()),
        Some(&NSColor::secondaryLabelColor()),
    );
    detail.setLineBreakMode(NSLineBreakMode::ByTruncatingMiddle);
    detail.setToolTip(Some(&NSString::from_str(&host.address)));
    let names = vertical(mtm, 2.0);
    names.addArrangedSubview(&name);
    names.addArrangedSubview(&detail);
    // The texts give way to the buttons: a long address shortens in its
    // middle, a long name at its end.
    for view in [&*name, &*detail] {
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
    let (toggle, toggle_action) = &host.toggle;
    let toggle = button(mtm, toggle, Some(tags.add(toggle_action)), !busy);
    toggle
        .widthAnchor()
        .constraintGreaterThanOrEqualToConstant(TOGGLE_WIDTH)
        .setActive(true);
    row.addView_inGravity(&toggle, NSStackViewGravity::Trailing);
    tags.menus.push([host.rename.clone(), host.remove.clone()]);
    let more = more_button(mtm, tags.menus.len() as isize - 1, &host.shown, !busy);
    row.addView_inGravity(&more, NSStackViewGravity::Trailing);
    row.setCustomSpacing_afterView(4.0, &toggle);
    full_width(&row, WIDTH);
    Retained::into_super(row)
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

/// "Add from profile…" on the left, "Done" on the right: Esc presses it.
fn footer(mtm: MainThreadMarker, busy: bool, tags: &mut Tags) -> Retained<NSView> {
    let row = NSStackView::new(mtm);
    row.setOrientation(NSUserInterfaceLayoutOrientation::Horizontal);
    row.setSpacing(12.0);
    let add = button(
        mtm,
        &format!("{}…", model::ADD_FROM_PROFILE),
        Some(tags.add(&Action::AddContext)),
        !busy,
    );
    if let Some(plus) = symbol("plus", 12.0, "Add") {
        add.setImage(Some(&plus));
        add.setImagePosition(NSCellImagePosition::ImageLeading);
    }
    if let Some(help) = model::help(&Action::AddContext) {
        add.setToolTip(Some(&NSString::from_str(&help)));
    }
    row.addView_inGravity(&add, NSStackViewGravity::Leading);
    let done = button(mtm, "Done", None, true);
    done.setKeyEquivalent(&NSString::from_str("\u{1b}"));
    done.widthAnchor()
        .constraintGreaterThanOrEqualToConstant(80.0)
        .setActive(true);
    row.addView_inGravity(&done, NSStackViewGravity::Trailing);
    for control in [&add, &done] {
        control.setControlSize(NSControlSize::Large);
    }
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

/// A button whose click runs the action with the tag `tag` (`None`:
/// "Done").
fn button(
    mtm: MainThreadMarker,
    title: &str,
    tag: Option<isize>,
    enabled: bool,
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
    match tag {
        Some(tag) => {
            control.setTag(tag);
            control.setEnabled(enabled);
        }
        None => control.setTag(DONE),
    }
    control
}

/// The "More" button of the row with the menu `menu`: a borderless
/// ellipsis in a circle.
fn more_button(
    mtm: MainThreadMarker,
    menu: isize,
    host: &str,
    enabled: bool,
) -> Retained<NSButton> {
    let target = target(mtm);
    let description = format!("More for {host}");
    let image = symbol("ellipsis.circle", 15.0, &description);
    // SAFETY: `more:` is a method of the target that takes the button; a
    // thread-local keeps the target for the life of the process.
    let control = unsafe {
        match &image {
            Some(image) => NSButton::buttonWithImage_target_action(
                image,
                Some(&target),
                Some(sel!(more:)),
                mtm,
            ),
            None => NSButton::buttonWithTitle_target_action(
                &NSString::from_str("…"),
                Some(&target),
                Some(sel!(more:)),
                mtm,
            ),
        }
    };
    control.setBordered(false);
    control.setContentTintColor(Some(&NSColor::secondaryLabelColor()));
    control.setToolTip(Some(&NSString::from_str("Rename or remove")));
    control.setTag(menu);
    control.setEnabled(enabled);
    control
}

/// Opens the menu of a "More" button under it.
fn more(sender: &NSButton) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Some(actions) = OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        open.menus.get(usize::try_from(sender.tag()).ok()?).cloned()
    }) else {
        return;
    };
    MENU.with_borrow_mut(|menu| *menu = actions.to_vec());
    let menu = NSMenu::new(mtm);
    menu.setAutoenablesItems(false);
    for (tag, (title, picture)) in [("Rename…", "pencil"), ("Remove", "trash")]
        .into_iter()
        .enumerate()
    {
        if tag > 0 {
            menu.addItem(&NSMenuItem::separatorItem(mtm));
        }
        // SAFETY: `chose:` is a method of the target that takes the line;
        // a thread-local keeps the target for the life of the process.
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &NSString::from_str(title),
                Some(sel!(chose:)),
                &NSString::from_str(""),
            )
        };
        // SAFETY: the target lives for the life of the process.
        unsafe { item.setTarget(Some(&target(mtm))) };
        item.setTag(tag as isize);
        item.setImage(symbol(picture, 13.0, title).as_deref());
        menu.addItem(&item);
    }
    let bounds = sender.bounds();
    let under = if sender.isFlipped() {
        bounds.size.height + 4.0
    } else {
        -4.0
    };
    menu.popUpMenuPositioningItem_atLocation_inView(None, NSPoint::new(0.0, under), Some(sender));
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

/// A line of the "More" menu that was open.
fn chose(tag: isize) {
    let Some(action) = MENU.with_borrow(|menu| menu.get(usize::try_from(tag).ok()?).cloned())
    else {
        return;
    };
    let Some(shared) = OPEN.with_borrow(|open| open.as_ref().map(|open| Arc::clone(&open.shared)))
    else {
        return;
    };
    work(&shared, move |seams| actions::perform(&action, seams));
}

/// A click on a button of the window.
fn pressed(tag: isize) {
    let Some((shared, window, action)) = OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        let action = match tag {
            DONE => None,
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
