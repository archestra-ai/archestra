//! How the menu and the dialogs of the tray icon look,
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
    /// The second text of a dialog: the notes, and the texts that need
    /// nothing of the person.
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
/// text broken into lines of the width it gets.
pub fn dialog_layout(
    dpi: u32,
    details: bool,
    buttons: usize,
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
    let (buttons, height) = footer(dpi, width, footer_top, &vec![0; buttons], px(12));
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
const FIELD_TEXT_INSET: i32 = 10;
const FIELD_RADIUS: i32 = 4;

/// The frame of the field at `dpi`, in pixels: how wide and how high the
/// round of each corner is, and how thick the line under the field is. That
/// line is one pixel of the screen, and thicker while the person types in
/// the field (`focused`).
pub fn field_frame(dpi: u32, focused: bool) -> (i32, i32) {
    let line = if focused { scaled(2, dpi) } else { 1 };
    (2 * scaled(FIELD_RADIUS, dpi), line)
}

/// The room on each side of a dialog that asks for a text, at the top, and
/// above the strip with the buttons.
const PADDING: i32 = 24;

/// The layout of a dialog that asks for a text. The text names the field.
/// The field is one line under it, as wide as the window without its
/// padding, and the buttons end where the field ends. `note`: one more line
/// under the field. `line` is the height of a line of the font; the text of
/// the field is in the middle of its frame.
pub fn field_layout(
    dpi: u32,
    buttons: usize,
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
    let (buttons, height) = footer(dpi, width, footer_top, &vec![0; buttons], padding);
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
#[cfg(test)]
mod tests {
    use super::*;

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
    fn a_dialog_at_150_percent_is_the_one_at_100_percent_made_larger() {
        let at = |dpi: u32| {
            dialog_layout(dpi, false, 2, |width| {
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
        let layout = dialog_layout(96, true, 2, |_| 20);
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
        assert_eq!(dialog_layout(96, false, 1, |_| 0).text.bottom, 22 + 20);
    }

    #[test]
    fn the_field_of_a_dialog_is_one_line_under_its_text() {
        let layout = field_layout(96, 2, false, 15, |width| {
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
        let noted = field_layout(96, 2, true, 15, |_| 15);
        let note = noted.note.expect("the note");
        assert_eq!((note.left, note.right), (24, 396));
        assert_eq!((note.top, note.bottom), (77, 92));
        assert_eq!(noted.footer_top, 92 + 24);

        // At twice the scale everything is twice as large, and a font that
        // is higher than the field makes the field higher.
        let large = field_layout(192, 2, false, 30, |_| 30);
        let field = large.field.expect("the field");
        assert_eq!(field.bottom - field.top, 56);
        let tall = field_layout(96, 2, false, 40, |_| 40);
        let field = tall.field.expect("the field");
        assert_eq!(field.bottom - field.top, 48);
        // The round of a corner grows with the scale; the line under the
        // field is one pixel, and thicker while the person types.
        assert_eq!(field_frame(96, false), (8, 1));
        assert_eq!(field_frame(96, true), (8, 2));
        assert_eq!(field_frame(144, false), (12, 1));
        assert_eq!(field_frame(144, true), (12, 3));
        assert_eq!(dialog_layout(96, false, 2, |_| 16).field, None);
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
