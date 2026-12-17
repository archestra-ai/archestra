//! The dialog of "Upload sessions" on macOS: an AppKit window that draws
//! [`upload_dialog::Dialog`], the same words as on Windows and Linux.
//!
//! - The count of the new sessions, and the check box "Leave some sessions
//!   out". Checked, the window grows down: the prompt for the agent with
//!   Copy, and the skip list, which the person can edit. A skip list that
//!   an agent writes to its file shows as it changes.
//! - Upload: the same window shows a bar and how far the upload is, with
//!   Stop, then Close.
//!
//! The window lives on the main thread, as all of AppKit. The tray action
//! that opens it waits on its worker until the person presses Upload
//! ([`open`]), then runs the upload and shows it here through the view of
//! the dialog. The read of the sessions runs on a thread of its own. There
//! is one window at most: opened again, it comes to the front.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::mpsc::Sender;

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{NSObject, ProtocolObject, Sel};
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSBorderType, NSBox, NSBoxType, NSButton, NSColor,
    NSControlSize, NSControlStateValueOff, NSControlStateValueOn, NSFont, NSFontAttributeName,
    NSForegroundColorAttributeName, NSMenu, NSMenuItem, NSPasteboard, NSPasteboardTypeString,
    NSProgressIndicator, NSProgressIndicatorStyle, NSScrollView, NSTextField, NSTextView,
    NSTitlePosition, NSView, NSWindow, NSWindowDelegate, NSWindowStyleMask,
};
use objc2_foundation::{
    NSAttributedString, NSMutableAttributedString, NSNotification, NSObjectProtocol, NSPoint,
    NSRange, NSRect, NSSize, NSString, NSTimer,
};

use super::to_front;
use crate::sessions::skip::SHOWN_PATH;
use crate::tray::actions::sessions::{Confirmed, UploadDialog};
use crate::tray::upload_dialog::{
    ASK_AGENT, Buttons, COPIED, COPY, COPY_TIP, Dialog, LEAVE_OUT, Opened, PASTE, Phase, Wake,
    kept_note,
};

/// The width of the window, in points.
const WIDTH: f64 = 560.0;
/// The space around the views, and between two of them.
const MARGIN: f64 = 20.0;
const GAP: f64 = 12.0;
const SMALL_GAP: f64 = 6.0;
const BUTTON_HEIGHT: f64 = 32.0;
const BUTTON_MIN_WIDTH: f64 = 88.0;
/// The box that takes what Claude wrote.
const SKIP_HEIGHT: f64 = 130.0;
/// The space inside the panel of the prompt, and the corners of the
/// panel and of the box.
const PADDING: f64 = 12.0;
const CORNER: f64 = 8.0;
/// The space above "Paste what Claude wrote".
const SECTION_GAP: f64 = 16.0;
/// The bold labels over the prompt and the box, and the font of code.
const SECTION_FONT: f64 = 12.0;
const MONO_FONT: f64 = 12.0;
/// The window reads the skip list file and the progress this often, in
/// seconds.
const TICK: f64 = 0.5;
/// The tags of the buttons at the bottom.
const DISMISS: isize = 0;
const UPLOAD_BUTTON: isize = 1;

/// The views of the window that is open.
struct Controls {
    window: Retained<NSWindow>,
    heading: Retained<NSTextField>,
    check: Retained<NSButton>,
    ask: Retained<NSTextField>,
    copy: Retained<NSButton>,
    /// The grey panel of the prompt, and its text.
    prompt: Retained<NSBox>,
    prompt_text: Retained<NSTextField>,
    skip_label: Retained<NSTextField>,
    /// The frame of the box Claude's answer is pasted in, and the box.
    skip_frame: Retained<NSBox>,
    skip: Retained<NSScrollView>,
    skip_text: Retained<NSTextView>,
    note: Retained<NSTextField>,
    error: Retained<NSTextField>,
    bar: Retained<NSProgressIndicator>,
    status: Retained<NSTextField>,
    dismiss: Retained<NSButton>,
    upload: Retained<NSButton>,
    timer: RefCell<Option<Retained<NSTimer>>>,
}

thread_local! {
    static DIALOG: RefCell<Option<Dialog>> = const { RefCell::new(None) };
    static CONTROLS: RefCell<Option<Rc<Controls>>> = const { RefCell::new(None) };
    /// The tray action that waits for Upload, until the person presses it
    /// or closes the window.
    static CONFIRM: RefCell<Option<Sender<Option<Confirmed>>>> = const { RefCell::new(None) };
    static TARGET: RefCell<Option<Retained<Target>>> = const { RefCell::new(None) };
    /// The window that closed, until AppKit is done with its close.
    static CLOSING: RefCell<Option<Retained<NSWindow>>> = const { RefCell::new(None) };
}

define_class!(
    // SAFETY:
    // - `NSObject` has no rules for its subclasses.
    // - `MainThreadOnly`: AppKit calls it on the main thread only: the
    //   controls, the window and the timer.
    // - The class does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ArchestraTrayUploadTarget"]
    struct Target;

    impl Target {
        /// A button at the bottom.
        #[unsafe(method(pressed:))]
        fn pressed(&self, sender: &NSButton) {
            pressed(sender.tag());
        }

        /// "Leave some sessions out".
        #[unsafe(method(checked:))]
        fn checked(&self, sender: &NSButton) {
            let on = sender.state() == NSControlStateValueOn;
            with_dialog(|dialog| dialog.leave_out = on);
            if on {
                start_timer();
            }
            render();
        }

        /// Copy: the prompt goes to the clipboard.
        #[unsafe(method(copy:))]
        fn copy(&self, _sender: &NSButton) {
            copy_prompt();
        }

        #[unsafe(method(tick:))]
        fn tick(&self, _timer: &NSTimer) {
            tick();
        }
    }

    unsafe impl NSObjectProtocol for Target {}

    unsafe impl NSWindowDelegate for Target {
        /// The close box, Cancel or Close: an upload goes on.
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _notification: &NSNotification) {
            closed();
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
    #[name = "ArchestraTrayUploadContent"]
    struct Content;

    impl Content {
        /// The views are laid out from the top.
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> bool {
            true
        }
    }
);

/// The target of the controls and the window, made once.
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

/// Works on the dialog of the window that is open. AppKit is not called
/// inside: a call can come back here.
fn with_dialog<T>(work: impl FnOnce(&mut Dialog) -> T) -> Option<T> {
    DIALOG.with_borrow_mut(|dialog| dialog.as_mut().map(work))
}

/// Wakes the main thread: `work` runs there, with the window open or not.
fn on_main(work: impl FnOnce() + Send + 'static) {
    DispatchQueue::main().exec_async(work);
}

/// Opens the window on the main thread. `confirm` gets the window for the
/// upload when the person presses Upload, or `None`: they closed the
/// window, or it is open already and comes to the front.
pub(super) fn open(
    mtm: MainThreadMarker,
    upload: UploadDialog,
    confirm: Sender<Option<Confirmed>>,
) {
    if let Some(controls) = controls() {
        let _ = confirm.send(None);
        to_front(mtm);
        controls.window.makeKeyAndOrderFront(None);
        return;
    }
    edit_keys(mtm);
    let title = upload.title.clone();
    let Opened { dialog, load } = Dialog::open(upload, wake());
    let controls = Rc::new(make(mtm, &title, &dialog));
    let uploading = dialog.phase == Phase::Uploading;
    DIALOG.set(Some(dialog));
    CONTROLS.set(Some(Rc::clone(&controls)));
    CONFIRM.set(Some(confirm));
    // Until it closes, it holds the start again of the tray for an update.
    crate::tray::actions::UPLOAD_WINDOW_OPEN.store(true, std::sync::atomic::Ordering::SeqCst);
    if uploading {
        start_timer();
    } else if let Some(load) = load {
        // The read, off this thread: the window answers meanwhile.
        std::thread::spawn(move || {
            let read = load();
            on_main(move || {
                with_dialog(|dialog| dialog.loaded(read));
                render();
            });
        });
    }
    render();
    controls.window.center();
    to_front(mtm);
    controls.window.makeKeyAndOrderFront(None);
}

/// Wakes the window when the upload printed a line or ended.
fn wake() -> Wake {
    Arc::new(|| on_main(render))
}

/// Makes the window and its views, all of them: the dialog shows those it
/// needs.
fn make(mtm: MainThreadMarker, title: &str, dialog: &Dialog) -> Controls {
    let target = target(mtm);
    let style = NSWindowStyleMask::Titled | NSWindowStyleMask::Closable;
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(WIDTH, 160.0));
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
    window.setDelegate(Some(ProtocolObject::from_ref(&*target)));
    let content: Retained<Content> = {
        let this = Content::alloc(mtm).set_ivars(());
        // SAFETY: `initWithFrame:` of `NSView` takes a rectangle.
        unsafe { msg_send![super(this), initWithFrame: frame] }
    };
    window.setContentView(Some(&content));

    let heading = label(mtm, &system_font());
    // SAFETY: `checked:` and `copy:` are methods of the target that take
    // the button; a thread-local keeps the target for the life of the
    // process.
    let (check, copy) = unsafe {
        (
            NSButton::checkboxWithTitle_target_action(
                &NSString::from_str(LEAVE_OUT),
                Some(&target),
                Some(sel!(checked:)),
                mtm,
            ),
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(COPY),
                Some(&target),
                Some(sel!(copy:)),
                mtm,
            ),
        )
    };
    check.setState(NSControlStateValueOff);
    let section = NSFont::boldSystemFontOfSize(SECTION_FONT);
    let ask = label(mtm, &section);
    ask.setStringValue(&NSString::from_str(ASK_AGENT));
    let small = NSFont::systemFontOfSize(NSFont::smallSystemFontSize());
    // The prompt: a grey panel with rounded corners and the text in it.
    let prompt = panel(mtm);
    prompt.setFillColor(&NSColor::labelColor().colorWithAlphaComponent(0.05));
    let prompt_text = label(mtm, &system_font());
    prompt_text.setStringValue(&NSString::from_str(&dialog.shown_prompt));
    // SAFETY: a tool tip of a button of this window.
    copy.setToolTip(Some(&NSString::from_str(COPY_TIP)));
    let skip_label = label(mtm, &section);
    skip_label.setStringValue(&NSString::from_str(PASTE));
    // The box that takes what Claude wrote: a frame in the accent colour
    // around a text view with no border of its own.
    let skip_frame = panel(mtm);
    skip_frame.setFillColor(&NSColor::textBackgroundColor());
    skip_frame.setBorderColor(&NSColor::controlAccentColor());
    skip_frame.setBorderWidth(1.5);
    let mono = NSFont::monospacedSystemFontOfSize_weight(MONO_FONT, 0.0);
    let (skip, skip_text) = text_box(mtm, &mono);
    skip.setBorderType(NSBorderType::NoBorder);
    skip.setDrawsBackground(false);
    skip_text.setDrawsBackground(false);
    skip_text.setEditable(true);
    skip_text.setRichText(false);
    skip_text.setAutomaticQuoteSubstitutionEnabled(false);
    skip_text.setAutomaticDashSubstitutionEnabled(false);
    skip_text.setAutomaticTextReplacementEnabled(false);
    skip_text.setAutomaticSpellingCorrectionEnabled(false);
    skip_text.setString(&NSString::from_str(&dialog.skip_text));
    let note = label(mtm, &small);
    note.setTextColor(Some(&NSColor::secondaryLabelColor()));
    note.setAttributedStringValue(&kept_note_text(&small));
    let error = label(mtm, &small);
    error.setTextColor(Some(&NSColor::systemRedColor()));
    let bar = NSProgressIndicator::new(mtm);
    bar.setStyle(NSProgressIndicatorStyle::Bar);
    bar.setMinValue(0.0);
    bar.setMaxValue(1.0);
    let status = label(mtm, &small);
    status.setTextColor(Some(&NSColor::secondaryLabelColor()));
    // SAFETY: as for the check box.
    let (dismiss, upload) = unsafe {
        (
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(""),
                Some(&target),
                Some(sel!(pressed:)),
                mtm,
            ),
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(""),
                Some(&target),
                Some(sel!(pressed:)),
                mtm,
            ),
        )
    };
    dismiss.setTag(DISMISS);
    upload.setTag(UPLOAD_BUTTON);
    for button in [&dismiss, &upload] {
        button.setControlSize(NSControlSize::Large);
    }
    // Enter presses Upload, Esc the button on its left.
    upload.setKeyEquivalent(&NSString::from_str("\r"));
    dismiss.setKeyEquivalent(&NSString::from_str("\u{1b}"));
    for view in [
        &*heading as &NSView,
        &check,
        &ask,
        &copy,
        &prompt,
        &prompt_text,
        &skip_label,
        &skip_frame,
        &skip,
        &note,
        &error,
        &bar,
        &status,
        &dismiss,
        &upload,
    ] {
        content.addSubview(view);
    }
    Controls {
        window,
        heading,
        check,
        ask,
        copy,
        prompt,
        prompt_text,
        skip_label,
        skip_frame,
        skip,
        skip_text,
        note,
        error,
        bar,
        status,
        dismiss,
        upload,
        timer: RefCell::new(None),
    }
}

fn system_font() -> Retained<NSFont> {
    NSFont::systemFontOfSize(NSFont::systemFontSize())
}

/// A box with rounded corners and no title: the panel of the prompt, and
/// the frame of the box of the skip list.
fn panel(mtm: MainThreadMarker) -> Retained<NSBox> {
    let panel = NSBox::new(mtm);
    panel.setBoxType(NSBoxType::Custom);
    panel.setTitlePosition(NSTitlePosition::NoTitle);
    panel.setBorderWidth(0.0);
    panel.setCornerRadius(CORNER);
    panel
}

/// "Kept in ~/.archestra/config.yaml for later uploads.", with the path in
/// the font of code.
fn kept_note_text(font: &NSFont) -> Retained<NSAttributedString> {
    let note = kept_note();
    let text = NSMutableAttributedString::from_nsstring(&NSString::from_str(&note));
    let whole = NSRange::new(0, note.encode_utf16().count());
    let path = note.find(SHOWN_PATH).map(|at| {
        NSRange::new(
            note[..at].encode_utf16().count(),
            SHOWN_PATH.encode_utf16().count(),
        )
    });
    let mono = NSFont::monospacedSystemFontOfSize_weight(font.pointSize(), 0.0);
    // SAFETY: `NSFontAttributeName` and `NSForegroundColorAttributeName`
    // take a font and a colour, and the ranges are within the text.
    unsafe {
        text.addAttribute_value_range(NSFontAttributeName, font, whole);
        text.addAttribute_value_range(
            NSForegroundColorAttributeName,
            &NSColor::secondaryLabelColor(),
            whole,
        );
        if let Some(path) = path {
            text.addAttribute_value_range(NSFontAttributeName, &mono, path);
        }
    }
    Retained::into_super(text)
}

/// A text that breaks into lines.
fn label(mtm: MainThreadMarker, font: &NSFont) -> Retained<NSTextField> {
    let label = NSTextField::wrappingLabelWithString(&NSString::from_str(""), mtm);
    label.setFont(Some(font));
    label.setSelectable(true);
    label
}

/// A box of text that scrolls, read-only until the caller says otherwise.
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

/// What [`render`] draws, read from the dialog at once.
struct View {
    heading: String,
    choice: bool,
    skip_list: bool,
    skip_error: Option<String>,
    buttons: Buttons,
    uploading: bool,
    /// The upload runs: the bar shows.
    running: bool,
    line: String,
    bar: Option<f64>,
    leave_out: bool,
}

/// The height of a label that breaks into lines at `width`.
fn height_of(label: &NSTextField, width: f64) -> f64 {
    label.setPreferredMaxLayoutWidth(width);
    label.fittingSize().height.ceil()
}

/// Draws the dialog as it is now: the texts, the views it needs, their
/// places and the height of the window. The text of the skip list stays as
/// the person typed it.
fn render() {
    let Some(controls) = controls() else {
        return;
    };
    let Some(view) = with_dialog(|dialog| View {
        heading: dialog.heading(),
        choice: dialog.shows_choice(),
        skip_list: dialog.shows_skip_list(),
        skip_error: dialog.skip_error.clone(),
        buttons: dialog.buttons(),
        uploading: dialog.phase == Phase::Uploading,
        running: dialog.phase == Phase::Uploading && !dialog.upload_ended(),
        line: dialog.upload_line(),
        bar: dialog.bar(),
        leave_out: dialog.leave_out,
    }) else {
        return;
    };
    let View {
        heading,
        choice,
        skip_list,
        skip_error,
        buttons,
        uploading,
        running,
        line,
        bar,
        leave_out,
    } = view;
    let width = WIDTH - 2.0 * MARGIN;
    let mut y = MARGIN;
    let place = |view: &NSView, y: f64, height: f64| {
        view.setFrame(NSRect::new(
            NSPoint::new(MARGIN, y),
            NSSize::new(width, height),
        ));
    };

    controls
        .heading
        .setStringValue(&NSString::from_str(&heading));
    let height = height_of(&controls.heading, width);
    place(&controls.heading, y, height);
    y += height + GAP;

    controls.check.setHidden(!choice);
    controls.check.setState(if leave_out || skip_list {
        NSControlStateValueOn
    } else {
        NSControlStateValueOff
    });
    if choice {
        place(&controls.check, y, 18.0);
        y += 18.0 + GAP;
    }

    for view in [
        &*controls.ask as &NSView,
        &controls.copy,
        &controls.prompt,
        &controls.prompt_text,
        &controls.skip_label,
        &controls.skip_frame,
        &controls.skip,
        &controls.note,
    ] {
        view.setHidden(!skip_list);
    }
    if skip_list {
        // "Ask Claude in any session", and Copy at the right of it.
        controls.copy.sizeToFit();
        let copy = controls.copy.frame().size;
        let copy_width = copy.width.max(64.0);
        controls.copy.setFrame(NSRect::new(
            NSPoint::new(WIDTH - MARGIN - copy_width, y),
            NSSize::new(copy_width, copy.height),
        ));
        controls.ask.setFrame(NSRect::new(
            NSPoint::new(MARGIN, y + (copy.height - 16.0) / 2.0),
            NSSize::new(width - copy_width - GAP, 16.0),
        ));
        y += copy.height + SMALL_GAP;
        // The request in its panel; Copy adds what the read found.
        let text_width = width - 2.0 * PADDING;
        let text_height = height_of(&controls.prompt_text, text_width);
        place(&controls.prompt, y, text_height + 2.0 * PADDING);
        controls.prompt_text.setFrame(NSRect::new(
            NSPoint::new(MARGIN + PADDING, y + PADDING),
            NSSize::new(text_width, text_height),
        ));
        y += text_height + 2.0 * PADDING + SECTION_GAP;
        place(&controls.skip_label, y, 16.0);
        y += 16.0 + SMALL_GAP;
        place(&controls.skip_frame, y, SKIP_HEIGHT);
        controls.skip.setFrame(NSRect::new(
            NSPoint::new(MARGIN + 4.0, y + 4.0),
            NSSize::new(width - 8.0, SKIP_HEIGHT - 8.0),
        ));
        y += SKIP_HEIGHT + SMALL_GAP;
        let height = height_of(&controls.note, width);
        place(&controls.note, y, height);
        y += height + SMALL_GAP;
    }
    let error = skip_error.filter(|_| skip_list);
    controls.error.setHidden(error.is_none());
    if let Some(error) = error {
        controls.error.setStringValue(&NSString::from_str(&error));
        let height = height_of(&controls.error, width);
        place(&controls.error, y, height);
        y += height + SMALL_GAP;
    }

    controls.bar.setHidden(!running);
    controls.status.setHidden(!uploading);
    if uploading {
        match bar {
            Some(fraction) => {
                // SAFETY: the bar of the window, on the main thread.
                unsafe { controls.bar.stopAnimation(None) };
                controls.bar.setIndeterminate(false);
                controls.bar.setDoubleValue(fraction);
            }
            None => {
                controls.bar.setIndeterminate(true);
                // SAFETY: as above.
                unsafe { controls.bar.startAnimation(None) };
            }
        }
        if running {
            place(&controls.bar, y, 20.0);
            y += 20.0 + SMALL_GAP;
        }
        controls.status.setStringValue(&NSString::from_str(&line));
        let height = height_of(&controls.status, width);
        place(&controls.status, y, height);
        y += height + GAP;
    }

    // The buttons, from the right: Upload, then Cancel, Stop or Close.
    y += SMALL_GAP;
    let mut right = WIDTH - MARGIN;
    controls.upload.setHidden(buttons.upload.is_none());
    if let Some(title) = buttons.upload {
        controls.upload.setTitle(&NSString::from_str(title));
        controls.upload.setEnabled(buttons.upload_enabled);
        right = place_button(&controls.upload, right, y);
    }
    controls
        .dismiss
        .setTitle(&NSString::from_str(buttons.dismiss));
    place_button(&controls.dismiss, right, y);
    y += BUTTON_HEIGHT + MARGIN;

    // The window keeps its top where it is, and grows or shrinks down.
    let window = &controls.window;
    let content = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(WIDTH, y));
    let wanted = window.frameRectForContentRect(content);
    let now = window.frame();
    if (now.size.height - wanted.size.height).abs() > 0.5 {
        let top = now.origin.y + now.size.height;
        let frame = NSRect::new(
            NSPoint::new(now.origin.x, top - wanted.size.height),
            wanted.size,
        );
        window.setFrame_display_animate(frame, true, window.isVisible());
    }
}

/// Places a button with its right side at `right`, and gives where the
/// next one on its left ends.
fn place_button(button: &NSButton, right: f64, y: f64) -> f64 {
    button.sizeToFit();
    let width = button.frame().size.width.max(BUTTON_MIN_WIDTH);
    button.setFrame(NSRect::new(
        NSPoint::new(right - width, y),
        NSSize::new(width, BUTTON_HEIGHT),
    ));
    right - width - GAP
}

/// Upload, or Cancel, Stop or Close.
fn pressed(tag: isize) {
    let Some(controls) = controls() else {
        return;
    };
    if tag == DISMISS {
        let stops = with_dialog(|dialog| {
            let stops = dialog.buttons().stops;
            if stops {
                dialog.stop();
            }
            stops
        });
        if stops != Some(true) {
            controls.window.performClose(None);
        }
        return;
    }
    let text = controls.skip_text.string().to_string();
    let started = with_dialog(|dialog| {
        dialog.set_skip_text(&text);
        if !dialog.buttons().upload_enabled || dialog.confirm().is_err() {
            return None;
        }
        Some(dialog.start_upload(wake()))
    })
    .flatten();
    if let Some(view) = started {
        if let Some(confirm) = CONFIRM.take() {
            let _ = confirm.send(Some(Confirmed {
                view: Box::new(view),
            }));
        }
        start_timer();
    }
    render();
}

fn copy_prompt() {
    let Some(prompt) = with_dialog(|dialog| dialog.prompt.clone()) else {
        return;
    };
    let pasteboard = NSPasteboard::generalPasteboard();
    pasteboard.clearContents();
    // SAFETY: `NSPasteboardTypeString` is a constant of AppKit.
    let copied = unsafe {
        pasteboard.setString_forType(&NSString::from_str(&prompt), NSPasteboardTypeString)
    };
    if copied && let Some(controls) = controls() {
        controls.copy.setTitle(&NSString::from_str(COPIED));
    }
}

/// Reads the skip list file and the progress on a timer, while the skip
/// list shows or the upload runs.
fn start_timer() {
    let Some(controls) = controls() else {
        return;
    };
    if controls.timer.borrow().is_some() {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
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
    controls.timer.replace(Some(timer));
}

fn stop_timer(controls: &Controls) {
    if let Some(timer) = controls.timer.take() {
        timer.invalidate();
    }
}

/// The skip list as the person types it or an agent writes it, and the
/// bar of the upload.
fn tick() {
    let Some(controls) = controls() else {
        return;
    };
    let typed = controls.skip_text.string().to_string();
    let reread = with_dialog(|dialog| {
        if !dialog.shows_skip_list() {
            dialog.check_watched();
            return None;
        }
        dialog.set_skip_text(&typed);
        dialog.reread_skip_list().then(|| dialog.skip_text.clone())
    })
    .flatten();
    if let Some(text) = reread {
        controls.skip_text.setString(&NSString::from_str(&text));
    }
    render();
}

/// The window closed: an upload goes on, and a tray action that waits for
/// Upload stops waiting. The window is let go once AppKit is done with its
/// close.
fn closed() {
    let Some(controls) = CONTROLS.take() else {
        return;
    };
    crate::tray::actions::UPLOAD_WINDOW_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
    stop_timer(&controls);
    if let Some(confirm) = CONFIRM.take() {
        let _ = confirm.send(None);
    }
    if let Some(mut dialog) = DIALOG.take() {
        dialog.closed();
    }
    controls.window.setDelegate(None);
    CLOSING.set(Some(Retained::clone(&controls.window)));
    on_main(|| CLOSING.set(None));
}

/// Gives the app a main menu with the keys of the Edit menu, once: with no
/// menu bar, AppKit has nothing that copies or pastes on ⌘C or ⌘V. The
/// menu does not show.
fn edit_keys(mtm: MainThreadMarker) {
    let app = NSApplication::sharedApplication(mtm);
    if app.mainMenu().is_some() {
        return;
    }
    let command = objc2_app_kit::NSEventModifierFlags::Command;
    let shift = objc2_app_kit::NSEventModifierFlags::Shift;
    let items: [(&str, Sel, &str, _); 7] = [
        ("Undo", sel!(undo:), "z", command),
        ("Redo", sel!(redo:), "z", command | shift),
        ("Cut", sel!(cut:), "x", command),
        ("Copy", sel!(copy:), "c", command),
        ("Paste", sel!(paste:), "v", command),
        ("Select All", sel!(selectAll:), "a", command),
        ("Close", sel!(performClose:), "w", command),
    ];
    let edit = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("Edit"));
    for (title, action, key, modifiers) in items {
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
        edit.addItem(&item);
    }
    let main = NSMenu::new(mtm);
    let top = NSMenuItem::new(mtm);
    top.setSubmenu(Some(&edit));
    main.addItem(&top);
    app.setMainMenu(Some(&main));
}
