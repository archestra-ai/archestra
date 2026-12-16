//! How the menu, the dialogs and the windows of the tray icon look,
//! from plain values, so that every system tests it: light or dark as the
//! person chose for apps, high contrast, and the sizes of the windows and
//! the icons at the scale of the screen. The drawing of each OS reads the values and applies
//! the result.

/// The look of the dialogs and the menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Light,
    Dark,
    /// The colours of the high contrast theme, and nothing of ours.
    HighContrast,
}

impl Look {
    /// The person's choice. `apps_use_light_theme`: Windows' choice of
    /// light or dark for apps, 0 for dark; `None` where it is not set, which
    /// is light. High contrast wins over both.
    pub fn choose(apps_use_light_theme: Option<u32>, high_contrast: bool) -> Self {
        if high_contrast {
            Self::HighContrast
        } else if apps_use_light_theme == Some(0) {
            Self::Dark
        } else {
            Self::Light
        }
    }

    pub fn is_dark(self) -> bool {
        self == Self::Dark
    }

    /// The colours of a dialog. Light and high contrast take the system's
    /// own, so that a theme of the person changes them too; dark has the
    /// colours of a Windows 11 dialog in dark.
    pub fn palette(self) -> Palette {
        match self {
            Self::Light => Palette {
                content: Paint::Window,
                text: Paint::WindowText,
                secondary: Paint::GrayText,
                details: Paint::Window,
                details_text: Paint::WindowText,
                footer: Paint::ButtonFace,
                field: Paint::Window,
                field_active: Paint::Window,
                field_border: Paint::Rgb(0xe0, 0xe0, 0xe0),
                field_line: Paint::Rgb(0x86, 0x86, 0x86),
            },
            // The grey text of the system is the text of a control that is
            // off there: the second text has the colour of the text.
            Self::HighContrast => Palette {
                secondary: Paint::WindowText,
                field_border: Paint::WindowText,
                field_line: Paint::WindowText,
                ..Self::Light.palette()
            },
            Self::Dark => Palette {
                content: Paint::Rgb(0x2b, 0x2b, 0x2b),
                text: Paint::Rgb(0xff, 0xff, 0xff),
                secondary: Paint::Rgb(0xc5, 0xc5, 0xc5),
                details: Paint::Rgb(0x1e, 0x1e, 0x1e),
                details_text: Paint::Rgb(0xff, 0xff, 0xff),
                footer: Paint::Rgb(0x20, 0x20, 0x20),
                // A text field of Windows 11 in dark: a little lighter than
                // the window, and darker while the person types in it.
                field: Paint::Rgb(0x37, 0x37, 0x37),
                field_active: Paint::Rgb(0x22, 0x22, 0x22),
                field_border: Paint::Rgb(0x45, 0x45, 0x45),
                field_line: Paint::Rgb(0x9a, 0x9a, 0x9a),
            },
        }
    }
}

/// A colour of a dialog: one of the system, or one of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Paint {
    /// The background of a window.
    Window,
    /// The text of a window.
    WindowText,
    /// A text of less weight than the text of a window.
    GrayText,
    /// The background of buttons and of the strip they are on.
    ButtonFace,
    /// The background of what is selected.
    Highlight,
    Rgb(u8, u8, u8),
}

/// The colours of a dialog: the area of the text and the details, and the
/// strip with the buttons under it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Palette {
    pub content: Paint,
    pub text: Paint,
    /// The second text of a window: the lines under the main ones.
    pub secondary: Paint,
    /// The box with the lines of a run.
    pub details: Paint,
    pub details_text: Paint,
    pub footer: Paint,
    /// The field of a dialog that asks for a text, and the same while the
    /// person types in it.
    pub field: Paint,
    pub field_active: Paint,
    /// The line around the field, and the stronger one under it. While the
    /// person types, the line under it has the accent colour
    /// ([`accent`]).
    pub field_border: Paint,
    pub field_line: Paint,
}

/// The accent colour of the person for a line or a text on the background
/// of `look`, from the accent palette that Windows keeps (`AccentPalette`:
/// eight colours of four bytes, from the lightest to the darkest, the
/// accent itself the fourth). Windows 11 takes the second on dark and the
/// fifth on light. `None`: no such palette, and the look has its own
/// ([`default_accent`]). High contrast has the colour of the selection.
pub fn accent(look: Look, palette: &[u8]) -> Option<Paint> {
    let index = match look {
        Look::Dark => 1,
        Look::Light => 4,
        Look::HighContrast => return Some(Paint::Highlight),
    };
    let colour = palette.chunks_exact(4).nth(index)?;
    (palette.len() >= 32).then_some(Paint::Rgb(colour[0], colour[1], colour[2]))
}

/// The accent colour of Windows 11 as it is installed, for `look`.
pub fn default_accent(look: Look) -> Paint {
    match look {
        Look::Dark => Paint::Rgb(0x60, 0xcd, 0xff),
        Look::Light => Paint::Rgb(0x00, 0x5f, 0xb8),
        Look::HighContrast => Paint::Highlight,
    }
}

/// From this build of Windows (10, version 1903) the menus of a program can
/// follow the dark choice for apps.
pub const DARK_MENUS_FROM_BUILD: u32 = 18362;

/// The attribute of a window that asks for a dark title bar, on this build.
/// `None`: none that is known, and the title bar stays as it is.
pub fn dark_title_bar_attribute(build: u32) -> Option<u32> {
    // DWMWA_USE_IMMERSIVE_DARK_MODE, as Windows 11 documents it; Windows 10
    // takes it from build 18985.
    (build >= 18985).then_some(20)
}

/// The attribute of a window that sets the colour of its title bar, on this
/// build: Windows 11 has it (DWMWA_CAPTION_COLOR). `None`: the title bar
/// keeps the colour of the system.
pub fn caption_colour_attribute(build: u32) -> Option<u32> {
    (build >= 22000).then_some(35)
}

/// The colour of the title bar of a dialog: the colour of its content in
/// the dark look, where the title bar of Windows is darker than a dialog
/// and the window would have three bands. `None`: the colour of the system.
/// That is also the answer when the person shows the accent colour on title
/// bars (`accent_on_title_bars`): it is their choice for every window.
pub fn caption_colour(look: Look, accent_on_title_bars: bool) -> Option<Paint> {
    (look.is_dark() && !accent_on_title_bars).then(|| look.palette().content)
}

/// The dots per inch of a screen at a scale of 100%.
pub const BASE_DPI: u32 = 96;

/// `value` pixels at 100%, at `dpi`, rounded as Windows rounds its own
/// sizes.
pub fn scaled(value: i32, dpi: u32) -> i32 {
    let dpi = dpi.max(1) as i32;
    (value * dpi + BASE_DPI as i32 / 2) / BASE_DPI as i32
}

/// The size of the icon of a notification. Windows 11 shows it in a toast,
/// larger than the large icon of a window: twice that is made smaller
/// there, not larger and blurred.
pub fn notification_icon_size(large_icon: i32) -> i32 {
    (2 * large_icon).min(256)
}

/// A rectangle in the client area of a dialog.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Area {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// Where everything of a dialog goes, as a Windows 11 message dialog has
/// it: the text (and the box of the details) on the background of the
/// window, then a strip with the buttons on the right.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DialogLayout {
    /// The size of the client area.
    pub width: i32,
    pub height: i32,
    pub text: Area,
    pub details: Option<Area>,
    /// The field of a dialog that asks for a text: its frame, and the text
    /// in it.
    pub field: Option<Area>,
    pub field_text: Option<Area>,
    /// One line under the field that the person reads and cannot change.
    pub note: Option<Area>,
    /// The top of the strip with the buttons.
    pub footer_top: i32,
    pub buttons: Vec<Area>,
}

/// The layout of a dialog at `dpi`. `text_height` gives the height of the
/// text broken into lines of the width it gets. `buttons`: the width of
/// the text of each button, in pixels at `dpi`: a long one makes its button
/// wider.
pub fn dialog_layout(
    dpi: u32,
    details: bool,
    buttons: &[i32],
    text_height: impl FnOnce(i32) -> i32,
) -> DialogLayout {
    let px = |value: i32| scaled(value, dpi);
    let width = px(if details { 560 } else { 420 });
    let padding = px(24);
    let text_top = px(22);
    let text_height = text_height(width - 2 * padding).max(px(20));
    let text = Area {
        left: padding,
        top: text_top,
        right: width - padding,
        bottom: text_top + text_height,
    };
    let details = details.then(|| Area {
        left: padding,
        top: text.bottom + px(14),
        right: width - padding,
        bottom: text.bottom + px(14) + px(200),
    });
    let content_bottom = details.map_or(text.bottom, |area| area.bottom);
    let footer_top = content_bottom + px(22);
    let (buttons, height) = footer(dpi, width, footer_top, buttons, px(12));
    DialogLayout {
        width,
        height,
        text,
        details,
        field: None,
        field_text: None,
        note: None,
        footer_top,
        buttons,
    }
}

/// The height of the field of a dialog at 100%, the room between its frame
/// and its text on the left and the right, and the radius of its corners:
/// a text field of Windows 11 for the font of a dialog.
const FIELD_HEIGHT: i32 = 28;
pub const FIELD_TEXT_INSET: i32 = 10;
const FIELD_RADIUS: i32 = 4;

/// The frame of the field at `dpi`, in pixels: how wide and how high the
/// round of each corner is, and how thick the line under the field is. That
/// line is one pixel of the screen, and thicker while the person types in
/// the field (`focused`).
pub fn field_frame(dpi: u32, focused: bool) -> (i32, i32) {
    let line = if focused { scaled(2, dpi) } else { 1 };
    (2 * scaled(FIELD_RADIUS, dpi), line)
}

/// The layout of a dialog that asks for a text. The text names the field.
/// The field is one line under it, as wide as the window without its
/// padding, and the buttons end where the field ends. `note`: one more line
/// under the field. `line` is the height of a line of the font; the text of
/// the field is in the middle of its frame. `buttons`: the width of the
/// text of each button, as [`dialog_layout`] has it.
pub fn field_layout(
    dpi: u32,
    buttons: &[i32],
    note: bool,
    line: i32,
    text_height: impl FnOnce(i32) -> i32,
) -> DialogLayout {
    let px = |value: i32| scaled(value, dpi);
    let width = px(420);
    let padding = px(PADDING);
    let text_top = px(16);
    let text = Area {
        left: padding,
        top: text_top,
        right: width - padding,
        bottom: text_top + text_height(width - 2 * padding).max(line),
    };
    let field = Area {
        left: padding,
        top: text.bottom + px(8),
        right: width - padding,
        bottom: text.bottom + px(8) + px(FIELD_HEIGHT).max(line + px(8)),
    };
    let text_top = field.top + (field.bottom - field.top - line) / 2;
    let field_text = Area {
        left: field.left + px(FIELD_TEXT_INSET),
        top: text_top,
        right: field.right - px(FIELD_TEXT_INSET),
        bottom: text_top + line,
    };
    let note = note.then(|| Area {
        left: padding,
        top: field.bottom + px(10),
        right: width - padding,
        bottom: field.bottom + px(10) + line,
    });
    let content_bottom = note.map_or(field.bottom, |area| area.bottom);
    let footer_top = content_bottom + padding;
    let (buttons, height) = footer(dpi, width, footer_top, buttons, padding);
    DialogLayout {
        width,
        height,
        text,
        details: None,
        field: Some(field),
        field_text: Some(field_text),
        note,
        footer_top,
        buttons,
    }
}

/// The filter of a file dialog as Windows takes it: for each kind of file
/// what a person reads, a 0, the pattern of the names, a 0; then one more
/// 0. `*` (every file) is `*.*` there.
pub fn file_filter(filters: &[(String, String)]) -> Vec<u16> {
    let mut filter = Vec::new();
    for (label, pattern) in filters {
        let pattern = if pattern == "*" { "*.*" } else { pattern };
        for text in [label.as_str(), pattern] {
            // A 0 inside a text would end the filter early.
            filter.extend(text.encode_utf16().filter(|unit| *unit != 0));
            filter.push(0);
        }
    }
    filter.push(0);
    filter
}

/// The smallest width of a button, at 100%, and the room on each side of
/// its text: a longer text makes the button wider.
const BUTTON_WIDTH: i32 = 88;
const BUTTON_TEXT_INSET: i32 = 12;

/// The buttons on the right of the strip that starts at `footer_top`, the
/// first one first, and the height of the window that ends with the strip.
/// `texts`: the width of the text of each button, in pixels at `dpi`.
/// `inset`: the room on the right of the last button, in pixels.
fn footer(dpi: u32, width: i32, footer_top: i32, texts: &[i32], inset: i32) -> (Vec<Area>, i32) {
    let px = |value: i32| scaled(value, dpi);
    let button_height = px(26);
    let (gap, strip) = (px(8), px(12));
    let widths: Vec<i32> = texts
        .iter()
        .map(|text| px(BUTTON_WIDTH).max(text + 2 * px(BUTTON_TEXT_INSET)))
        .collect();
    let mut right = width - inset;
    let mut buttons: Vec<Area> = widths
        .iter()
        .rev()
        .map(|width| {
            let area = Area {
                left: right - width,
                top: footer_top + strip,
                right,
                bottom: footer_top + strip + button_height,
            };
            right = area.left - gap;
            area
        })
        .collect();
    buttons.reverse();
    (buttons, footer_top + strip + button_height + strip)
}

/// The style of the title of a window. The window of Windows uses it.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextStyle {
    /// What the person does now, or what happened: one per window.
    Title,
}

/// A font of the window, made from the message font of the system.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FontSpec {
    /// The size of the message font times `numerator / denominator`.
    pub numerator: i32,
    pub denominator: i32,
    pub semibold: bool,
    /// The faces of fixed pitch to take, the first that the system has.
    /// Empty: the face of the message font.
    pub fixed_faces: &'static [&'static str],
}

#[cfg_attr(not(windows), allow(dead_code))]
impl TextStyle {
    pub fn font(self) -> FontSpec {
        match self {
            Self::Title => FontSpec {
                numerator: 4,
                denominator: 3,
                semibold: true,
                fixed_faces: &[],
            },
        }
    }
}

/// The space between the title of a window and the text under it, at 100%.
const BODY_GAP: i32 = 8;
/// The room on each side of a window, at the top, and above the strip
/// with the buttons.
const PADDING: i32 = 24;

/// Where the parts of one host go in the hosts window: its name over its
/// address on the left, its state, then its three buttons on the right.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRowLayout {
    pub name: Area,
    pub address: Area,
    pub state: Area,
    pub buttons: [Area; 3],
}

/// Where everything of the hosts window goes: a text over the rows when
/// there is one, a row for each host, then a strip with "Add from
/// profile…" on the left and "Close" on the right.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostsLayout {
    pub width: i32,
    pub height: i32,
    pub note: Option<Area>,
    pub rows: Vec<HostRowLayout>,
    pub footer_top: i32,
    pub add: Area,
    pub close: Area,
}

/// The width of the state of a host, at 100%.
const HOST_STATE_WIDTH: i32 = 96;

/// The layout of the hosts window at `dpi`. `line`: the height of a line
/// of the font. `note_height`: the height of the note broken into lines of
/// the width it gets, when there is a note. `row_buttons`: the width of the widest text of each
/// of the three buttons of a row; `add` and `close`: of the buttons of the
/// strip. The buttons of every row have the same widths, so that they
/// stand in columns.
pub fn hosts_layout(
    dpi: u32,
    rows: usize,
    line: i32,
    note_height: Option<&dyn Fn(i32) -> i32>,
    row_buttons: [i32; 3],
    (add, close): (i32, i32),
) -> HostsLayout {
    let px = |value: i32| scaled(value, dpi);
    let width = px(640);
    let padding = px(PADDING);
    let right = width - padding;
    let button_height = px(26);
    let button_width = |text: i32| px(72).max(text + 2 * px(BUTTON_TEXT_INSET));
    let mut y = padding;
    let note = note_height.map(|height| {
        let area = Area {
            left: padding,
            top: y,
            right,
            bottom: y + height(right - padding).max(line),
        };
        y = area.bottom + px(16);
        area
    });
    let widths = row_buttons.map(button_width);
    let buttons_left = right - widths.iter().sum::<i32>() - 2 * px(8);
    let state_left = buttons_left - px(12) - px(HOST_STATE_WIDTH);
    let rows: Vec<HostRowLayout> = (0..rows)
        .map(|_| {
            let height = (2 * line + px(2)).max(button_height);
            let name = Area {
                left: padding,
                top: y,
                right: state_left - px(12),
                bottom: y + line,
            };
            let address = Area {
                top: name.bottom + px(2),
                bottom: name.bottom + px(2) + line,
                ..name
            };
            let middle = y + (height - button_height) / 2;
            let state = Area {
                left: state_left,
                top: y + (height - line) / 2,
                right: buttons_left - px(12),
                bottom: y + (height - line) / 2 + line,
            };
            let mut left = buttons_left;
            let buttons = widths.map(|width| {
                let area = Area {
                    left,
                    top: middle,
                    right: left + width,
                    bottom: middle + button_height,
                };
                left = area.right + px(8);
                area
            });
            y += height + px(14);
            HostRowLayout {
                name,
                address,
                state,
                buttons,
            }
        })
        .collect();
    let bottom = if rows.is_empty() && note.is_none() {
        padding
    } else {
        y - px(14)
    };
    let footer_top = bottom + padding;
    let strip = px(12);
    let top = footer_top + strip;
    let add = Area {
        left: padding,
        top,
        right: padding + button_width(add).max(px(BUTTON_WIDTH)),
        bottom: top + button_height,
    };
    let close = Area {
        left: right - button_width(close).max(px(BUTTON_WIDTH)),
        top,
        right,
        bottom: top + button_height,
    };
    HostsLayout {
        width,
        height: top + button_height + strip,
        note,
        rows,
        footer_top,
        add,
        close,
    }
}

/// The size of the review window of the sessions at 100%, when it opens,
/// and the smallest size the person can make it.
#[cfg_attr(not(windows), allow(dead_code))]
pub const REVIEW_SIZE: (i32, i32) = (900, 720);
#[cfg_attr(not(windows), allow(dead_code))]
pub const REVIEW_MIN_SIZE: (i32, i32) = (560, 380);

/// A text of the review window of the sessions, to measure. A text with
/// nothing to say measures 0 and takes no room.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewPiece {
    Heading,
    /// What the step is, or what the window waits for.
    Text,
    /// Under the bar of the upload: how far it is.
    Status,
    /// What goes: the totals, and the rule files and skills.
    Totals,
}

/// The rows of controls of a step of the review window, between its text
/// and its list.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReviewRows {
    /// The search field, with the state of the search after it.
    pub search: bool,
    /// The choice of the limit: `Some` with the width of its label.
    pub limit: Option<i32>,
    /// The bar of the upload, and its status under it.
    pub progress: bool,
    /// Under the list: what the session that is selected holds.
    pub preview: bool,
}

/// Where everything of the review window of the sessions goes: the heading
/// and the text at the top, the rows of the step, the list in the room that
/// is left (with the preview of the selected session under it, when the
/// step has it), the line of what goes, then the strip with buttons on the
/// left and on the right. A row the step has not is an empty area.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewLayout {
    pub heading: Area,
    pub text: Area,
    pub search: Area,
    pub search_state: Area,
    pub limit_label: Area,
    pub limit: Area,
    pub progress: Area,
    pub status: Area,
    pub list: Area,
    pub preview: Area,
    pub totals: Area,
    pub footer_top: i32,
    /// The buttons on the left of the strip, then those on the right.
    pub buttons: Vec<Area>,
}

/// The layout of the review window in a client area of `size` at `dpi`.
/// `left` and `right`: the width of the text of each button on each side
/// of the strip, in pixels. `measure` gives the height of a text at a
/// width.
pub fn review_layout(
    dpi: u32,
    size: (i32, i32),
    rows: ReviewRows,
    left: &[i32],
    right: &[i32],
    measure: impl Fn(ReviewPiece, i32) -> i32,
) -> ReviewLayout {
    let px = |value: i32| scaled(value, dpi);
    let (width, height) = size;
    let padding = px(PADDING);
    let inner = (width - 2 * padding).max(1);
    let line = |top: i32, bottom: i32| Area {
        left: padding,
        top,
        right: padding + inner,
        bottom,
    };
    let none = |top: i32| line(top, top);
    let heading = line(padding, padding + measure(ReviewPiece::Heading, inner));
    let text_top = heading.bottom + px(BODY_GAP);
    let text = line(text_top, text_top + measure(ReviewPiece::Text, inner));
    let mut at = text.bottom + px(16);

    let field_height = px(24);
    let (mut search, mut search_state) = (none(at), none(at));
    if rows.search {
        // A text field as the dialogs have it: its frame. The text goes
        // inside it, `FIELD_TEXT_INSET` from its sides.
        let frame_height = px(FIELD_HEIGHT);
        let field = (inner * 45 / 100).clamp(px(200).min(inner), px(360).max(1));
        search = Area {
            right: padding + field,
            ..line(at, at + frame_height)
        };
        // The state of the search: one line, its middle on the field's.
        let state_top = at + (frame_height - px(16)) / 2;
        search_state = Area {
            left: search.right + px(12),
            ..line(state_top, state_top + px(16))
        };
        at = search.bottom + px(BODY_GAP);
    }
    let (mut limit_label, mut limit) = (none(at), none(at));
    if let Some(label) = rows.limit {
        let label_top = at + (field_height - px(16)) / 2;
        limit_label = Area {
            right: padding + label,
            ..line(label_top, label_top + px(16))
        };
        limit = Area {
            left: limit_label.right + px(8),
            right: (limit_label.right + px(8) + px(200)).min(padding + inner),
            ..line(at, at + field_height)
        };
        at = limit.bottom + px(BODY_GAP);
    }
    let (mut progress, mut status) = (none(at), none(at));
    if rows.progress {
        progress = line(at, at + px(16));
        let status_top = progress.bottom + px(BODY_GAP);
        status = line(status_top, status_top + measure(ReviewPiece::Status, inner));
        at = status.bottom + px(BODY_GAP);
    }
    let list_top = at + px(8);

    // The strip ends the window; the room left above it is the list's.
    let button_height = px(26);
    let strip = px(12);
    let footer_top = height - (strip + button_height + strip);
    let mut bottom = footer_top - px(16);
    let mut under = |piece: ReviewPiece| {
        let tall = measure(piece, inner);
        let area = line(bottom - tall, bottom);
        if tall > 0 {
            bottom = area.top - px(BODY_GAP);
        }
        area
    };
    let totals = under(ReviewPiece::Totals);
    let bottom = bottom.max(list_top);
    let (list, preview) = if rows.preview {
        // The list keeps 40% of the room, and room for a few rows; the
        // preview has the rest, to read.
        let room = bottom - list_top;
        let gap = px(BODY_GAP);
        let list_height = (room * 40 / 100).max(px(110)).min(room);
        let list = line(list_top, list_top + list_height);
        let preview_top = (list.bottom + gap).min(bottom);
        (list, line(preview_top, bottom))
    } else {
        (line(list_top, bottom), none(bottom))
    };

    let (mut buttons, _) = footer(dpi, width, footer_top, right, padding);
    let mut at = padding;
    let mut on_left: Vec<Area> = left
        .iter()
        .map(|text| {
            let width = px(BUTTON_WIDTH).max(text + 2 * px(BUTTON_TEXT_INSET));
            let area = Area {
                left: at,
                top: footer_top + strip,
                right: at + width,
                bottom: footer_top + strip + button_height,
            };
            at = area.right + px(8);
            area
        })
        .collect();
    on_left.append(&mut buttons);
    ReviewLayout {
        heading,
        text,
        search,
        search_state,
        limit_label,
        limit,
        progress,
        status,
        list,
        preview,
        totals,
        footer_top,
        buttons: on_left,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_review_list_takes_the_room_between_the_rows_and_the_lines_under_it() {
        let measure = |piece, _| match piece {
            ReviewPiece::Heading => 24,
            ReviewPiece::Text => 40,
            ReviewPiece::Status => 16,
            ReviewPiece::Totals => 16,
        };
        let rows = ReviewRows {
            search: true,
            limit: Some(60),
            progress: false,
            preview: false,
        };
        let layout = review_layout(96, (820, 560), rows, &[60, 70], &[120, 40], measure);
        assert_eq!(
            layout.heading,
            Area {
                left: 24,
                top: 24,
                right: 796,
                bottom: 48
            }
        );
        assert_eq!(layout.text.top, 56);
        // The search field takes 45% of the width, its state the rest.
        assert_eq!((layout.search.top, layout.search.bottom), (112, 140));
        assert_eq!(layout.search.right - layout.search.left, 347);
        assert_eq!(layout.search_state.left, layout.search.right + 12);
        assert_eq!(layout.search_state.right, 796);
        assert_eq!((layout.limit.top, layout.limit_label.right), (148, 84));
        assert_eq!(layout.limit.left, 92);
        assert_eq!(layout.list.top, layout.limit.bottom + 16);
        // No progress and no preview on this step.
        assert_eq!(layout.progress.top, layout.progress.bottom);
        assert_eq!(layout.preview.top, layout.preview.bottom);
        // The strip: 12 + 26 + 12 at the bottom.
        assert_eq!(layout.footer_top, 510);
        assert_eq!(layout.totals.bottom, 494);
        assert_eq!(layout.list.bottom, layout.totals.top - 8);
        // Two on the left from the padding, two on the right to it.
        assert_eq!(layout.buttons.len(), 4);
        assert_eq!(layout.buttons[0].left, 24);
        assert_eq!(layout.buttons[1].left, layout.buttons[0].right + 8);
        assert_eq!(layout.buttons[3].right, 820 - 24);
        assert!(layout.buttons[2].right < layout.buttons[3].left);
        // A short text keeps the smallest width of a button.
        assert_eq!(layout.buttons[3].right - layout.buttons[3].left, 88);

        // The upload: the bar and its status above the list of its lines.
        let upload = ReviewRows {
            progress: true,
            ..ReviewRows::default()
        };
        let layout = review_layout(96, (820, 560), upload, &[], &[60], measure);
        assert_eq!(layout.search.top, layout.search.bottom);
        assert_eq!((layout.progress.top, layout.progress.bottom), (112, 128));
        assert_eq!((layout.status.top, layout.status.bottom), (136, 152));
        assert_eq!(layout.list.top, 168);

        // The sessions: the preview under the list, which keeps 40%.
        let sessions = ReviewRows {
            search: true,
            preview: true,
            ..ReviewRows::default()
        };
        let layout = review_layout(96, (820, 560), sessions, &[60], &[60], measure);
        let room = layout.totals.top - 8 - layout.list.top;
        assert_eq!(layout.list.bottom - layout.list.top, room * 40 / 100);
        assert_eq!(layout.preview.top, layout.list.bottom + 8);
        assert_eq!(layout.preview.bottom, layout.totals.top - 8);
    }

    #[test]
    fn a_review_window_too_small_for_its_texts_keeps_an_empty_list_in_place() {
        let rows = ReviewRows {
            search: true,
            ..ReviewRows::default()
        };
        let layout = review_layout(96, (560, 120), rows, &[], &[80], |_, _| 30);
        assert_eq!(layout.list.bottom, layout.list.top);
    }

    #[test]
    fn the_look_follows_the_choice_for_apps_and_high_contrast_wins() {
        assert_eq!(Look::choose(Some(0), false), Look::Dark);
        assert_eq!(Look::choose(Some(1), false), Look::Light);
        assert_eq!(Look::choose(None, false), Look::Light, "not set is light");
        assert_eq!(Look::choose(Some(0), true), Look::HighContrast);
        assert_eq!(Look::choose(Some(1), true), Look::HighContrast);
        assert!(Look::Dark.is_dark());
        assert!(!Look::HighContrast.is_dark());
    }

    /// The hosts window: the rows one under the other, each with its
    /// buttons in the same columns at the right edge and its state left of
    /// them; the strip with "Add from profile…" on the left and "Close" on
    /// the right. At 200% everything is twice as large.
    #[test]
    fn the_hosts_window_has_its_buttons_in_columns() {
        let layout = hosts_layout(96, 2, 16, None, [60, 50, 55], (110, 40));
        assert_eq!(layout.width, 640);
        assert_eq!(layout.note, None);
        let [first, second] = [&layout.rows[0], &layout.rows[1]];
        assert_eq!(first.name.left, 24);
        assert_eq!(first.address.top, first.name.bottom + 2);
        assert!(second.name.top > first.address.bottom);
        for (one, other) in first.buttons.iter().zip(&second.buttons) {
            assert_eq!((one.left, one.right), (other.left, other.right));
        }
        assert_eq!(first.buttons[2].right, 640 - 24);
        assert!(first.state.right < first.buttons[0].left);
        assert!(first.name.right < first.state.left);
        assert_eq!((layout.add.left, layout.close.right), (24, 616));
        assert_eq!(layout.add.top, layout.footer_top + 12);
        assert_eq!(layout.height, layout.add.bottom + 12);
        // A note over the rows pushes them down.
        let noted = hosts_layout(
            96,
            1,
            16,
            Some(&|width| if width == 592 { 40 } else { 0 }),
            [60, 50, 55],
            (110, 40),
        );
        let note = noted.note.expect("the note");
        assert_eq!(note.bottom - note.top, 40);
        assert!(noted.rows[0].name.top > note.bottom);
        // No host and no note: only the strip.
        let empty = hosts_layout(96, 0, 16, None, [60, 50, 55], (110, 40));
        assert_eq!(empty.footer_top, 48);
        let double = hosts_layout(192, 2, 32, None, [120, 100, 110], (220, 80));
        assert_eq!(double.width, 2 * layout.width);
        assert_eq!(double.height, 2 * layout.height);
    }

    #[test]
    fn only_the_dark_look_has_colours_of_its_own() {
        let system = |palette: Palette| {
            [
                palette.content,
                palette.text,
                palette.secondary,
                palette.details,
                palette.details_text,
                palette.footer,
            ]
            .iter()
            .all(|paint| !matches!(paint, Paint::Rgb(..)))
        };
        assert!(system(Look::Light.palette()));
        assert!(system(Look::HighContrast.palette()), "nothing forced");
        let dark = Look::Dark.palette();
        let light_on_dark = |text: Paint, background: Paint| match (text, background) {
            (Paint::Rgb(text, ..), Paint::Rgb(background, ..)) => text > 0xc0 && background < 0x40,
            _ => false,
        };
        assert!(light_on_dark(dark.text, dark.content));
        assert!(light_on_dark(dark.secondary, dark.content));
        // High contrast: no grey of ours, the text of the theme.
        assert_eq!(Look::HighContrast.palette().secondary, Paint::WindowText);
        assert_eq!(Look::Light.palette().secondary, Paint::GrayText);
        assert!(light_on_dark(dark.details_text, dark.details));
        assert_ne!(dark.content, dark.footer, "the strip of the buttons shows");
    }

    #[test]
    fn the_dark_menus_and_title_bar_need_a_recent_windows() {
        assert_eq!(DARK_MENUS_FROM_BUILD, 18362);
        assert_eq!(dark_title_bar_attribute(17763), None);
        assert_eq!(dark_title_bar_attribute(19045), Some(20));
        assert_eq!(dark_title_bar_attribute(26200), Some(20));
    }

    #[test]
    fn sizes_follow_the_scale_of_the_screen() {
        let small: Vec<i32> = [96, 120, 144, 168, 192, 216, 240, 288]
            .map(|dpi| scaled(16, dpi))
            .to_vec();
        assert_eq!(small, [16, 20, 24, 28, 32, 36, 40, 48]);
        assert_eq!(scaled(32, 144), 48);
        assert_eq!(scaled(13, 144), 20, "half a pixel goes up");
        assert_eq!(notification_icon_size(48), 96);
        assert_eq!(notification_icon_size(160), 256, "at most the largest");
    }

    #[test]
    fn a_long_label_makes_its_button_of_a_dialog_wider() {
        // "Choose sessions" is about 100 px wide at 100%: wider than the
        // smallest button.
        let layout = dialog_layout(96, false, &[100, 30], |_| 20);
        let widths: Vec<i32> = layout
            .buttons
            .iter()
            .map(|area| area.right - area.left)
            .collect();
        assert_eq!(widths, [100 + 2 * BUTTON_TEXT_INSET, BUTTON_WIDTH]);
        let field = field_layout(96, &[100], false, 15, |_| 15);
        assert_eq!(
            field.buttons[0].right - field.buttons[0].left,
            100 + 2 * BUTTON_TEXT_INSET
        );
    }

    #[test]
    fn a_dialog_at_150_percent_is_the_one_at_100_percent_made_larger() {
        let at = |dpi: u32| {
            dialog_layout(dpi, false, &[0, 0], |width| {
                assert_eq!(width, scaled(420 - 48, dpi));
                // Two lines of the message font.
                scaled(32, dpi)
            })
        };
        let normal = at(96);
        assert_eq!((normal.width, normal.height), (420, 22 + 32 + 22 + 50));
        assert_eq!(
            normal.text,
            Area {
                left: 24,
                top: 22,
                right: 396,
                bottom: 54,
            }
        );
        assert_eq!(normal.footer_top, 76);
        // The buttons are on the right of the strip, the first one first.
        assert_eq!(
            normal.buttons,
            [
                Area {
                    left: 224,
                    top: 88,
                    right: 312,
                    bottom: 114,
                },
                Area {
                    left: 320,
                    top: 88,
                    right: 408,
                    bottom: 114,
                },
            ]
        );
        let large = at(144);
        assert_eq!((large.width, large.height), (630, 189));
        assert_eq!(large.text.left, 36);
        assert_eq!(large.buttons[1].right, 630 - 18);
        assert_eq!(large.buttons[1].bottom - large.buttons[1].top, 39);
    }

    #[test]
    fn the_details_go_between_the_text_and_the_buttons() {
        let layout = dialog_layout(96, true, &[0, 0], |_| 20);
        let details = layout.details.expect("the box of the details");
        assert_eq!(layout.width, 560);
        assert_eq!(
            (details.top, details.bottom),
            (22 + 20 + 14, 22 + 20 + 14 + 200)
        );
        assert_eq!((details.left, details.right), (24, 536));
        assert_eq!(layout.footer_top, details.bottom + 22);
        assert_eq!(layout.height, layout.footer_top + 50);
        // A text of no height still gets one line.
        assert_eq!(dialog_layout(96, false, &[0], |_| 0).text.bottom, 22 + 20);
    }

    #[test]
    fn the_field_of_a_dialog_is_one_line_under_its_text() {
        let layout = field_layout(96, &[0, 0], false, 15, |width| {
            assert_eq!(width, 420 - 48);
            15
        });
        let field = layout.field.expect("the field");
        assert_eq!((layout.text.top, layout.text.bottom), (16, 31));
        assert_eq!((field.left, field.right), (24, 396));
        assert_eq!((field.top, field.bottom), (39, 67));
        // Its text is in the middle of its frame, with room on both sides.
        let text = layout.field_text.expect("the text of the field");
        assert_eq!((text.left, text.right), (34, 386));
        assert_eq!((text.top, text.bottom), (45, 60));
        assert_eq!((layout.details, layout.note), (None, None));
        assert_eq!(layout.footer_top, 67 + 24);
        assert_eq!((layout.width, layout.height), (420, 91 + 50));
        // The buttons end where the field ends.
        assert_eq!(layout.buttons.len(), 2);
        assert_eq!(layout.buttons[1].right, field.right);

        // A line that the person only reads is under the field.
        let noted = field_layout(96, &[0, 0], true, 15, |_| 15);
        let note = noted.note.expect("the note");
        assert_eq!((note.left, note.right), (24, 396));
        assert_eq!((note.top, note.bottom), (77, 92));
        assert_eq!(noted.footer_top, 92 + 24);

        // At twice the scale everything is twice as large, and a font that
        // is higher than the field makes the field higher.
        let large = field_layout(192, &[0, 0], false, 30, |_| 30);
        let field = large.field.expect("the field");
        assert_eq!(field.bottom - field.top, 56);
        let tall = field_layout(96, &[0, 0], false, 40, |_| 40);
        let field = tall.field.expect("the field");
        assert_eq!(field.bottom - field.top, 48);
        // The round of a corner grows with the scale; the line under the
        // field is one pixel, and thicker while the person types.
        assert_eq!(field_frame(96, false), (8, 1));
        assert_eq!(field_frame(96, true), (8, 2));
        assert_eq!(field_frame(144, false), (12, 1));
        assert_eq!(field_frame(144, true), (12, 3));
        assert_eq!(dialog_layout(96, false, &[0, 0], |_| 16).field, None);
    }

    #[test]
    fn the_accent_is_the_one_of_the_person_for_the_look() {
        // Light 3, light 2, light 1, the accent, dark 1, dark 2, dark 3.
        let mut palette = Vec::new();
        for index in 0..8u8 {
            palette.extend([index, 0x10 + index, 0x20 + index, 0xff]);
        }
        assert_eq!(
            accent(Look::Dark, &palette),
            Some(Paint::Rgb(1, 0x11, 0x21))
        );
        assert_eq!(
            accent(Look::Light, &palette),
            Some(Paint::Rgb(4, 0x14, 0x24))
        );
        // High contrast has its own, whatever the palette.
        assert_eq!(accent(Look::HighContrast, &[]), Some(Paint::Highlight));
        // No palette, or one that is cut: the accent of Windows as installed.
        assert_eq!(accent(Look::Dark, &[]), None);
        assert_eq!(accent(Look::Light, &palette[..20]), None);
        assert_eq!(default_accent(Look::Dark), Paint::Rgb(0x60, 0xcd, 0xff));
    }

    #[test]
    fn the_title_bar_has_the_colour_of_a_dark_dialog_on_windows_11() {
        assert_eq!(caption_colour_attribute(19045), None);
        assert_eq!(caption_colour_attribute(22000), Some(35));
        assert_eq!(
            caption_colour(Look::Dark, false),
            Some(Look::Dark.palette().content)
        );
        // The person shows the accent colour on title bars: it stays.
        assert_eq!(caption_colour(Look::Dark, true), None);
        // Light and high contrast keep the title bar of the system.
        assert_eq!(caption_colour(Look::Light, false), None);
        assert_eq!(caption_colour(Look::HighContrast, false), None);
    }

    #[test]
    fn the_filter_of_a_file_dialog_ends_each_text_with_a_zero() {
        let filter = file_filter(&[
            (
                "Acme AI profile (archestra-context*.json)".to_owned(),
                "archestra-context*.json".to_owned(),
            ),
            ("All files".to_owned(), "*".to_owned()),
        ]);
        assert_eq!(
            String::from_utf16_lossy(&filter),
            "Acme AI profile (archestra-context*.json)\0archestra-context*.json\0All files\0*.*\0\0"
        );
        assert_eq!(file_filter(&[]), [0]);
    }
}
