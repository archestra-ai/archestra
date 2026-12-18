//! The screen as lines, and the writes that bring the terminal from one
//! frame to the next.
//!
//! The screen is the mark, one row per resource, and the area below the rows
//! (the keys, the outage panel, a prompt, the result lines). Each change sets
//! new lines; [`Renderer::draw`] writes only the lines that changed. A line
//! that only grew (the dots of a row in progress) gets just its new end, so
//! nothing on screen is rewritten while it animates: glyph spinners that
//! redraw in place strobe in some terminals.

/// The alternate screen, line wrap off, from the top.
pub const ENTER_SCREEN: &[u8] = b"\x1b[?1049h\x1b[?7l\x1b[H\x1b[2J";
/// Line wrap on, back to the normal screen.
pub const LEAVE_SCREEN: &[u8] = b"\x1b[?7h\x1b[?1049l";

/// The colours of today's startup screen.
#[derive(Debug, Clone, Copy)]
pub struct Palette {
    pub title: &'static str,
    pub accent: &'static str,
    pub error: &'static str,
    pub warn: &'static str,
    pub dim: &'static str,
    pub logo: &'static str,
    pub reset: &'static str,
}

impl Palette {
    pub const COLOR: Self = Self {
        title: "\x1b[1;36m",
        accent: "\x1b[95m",
        error: "\x1b[1;31m",
        warn: "\x1b[33m",
        dim: "\x1b[2m",
        logo: "\x1b[1m",
        reset: "\x1b[0m",
    };
    pub const PLAIN: Self = Self {
        title: "",
        accent: "",
        error: "",
        warn: "",
        dim: "",
        logo: "",
        reset: "",
    };

    /// No colours when `NO_COLOR` is set, as today.
    pub fn from_env() -> Self {
        if std::env::var_os("NO_COLOR").is_some() {
            Self::PLAIN
        } else {
            Self::COLOR
        }
    }
}

/// The mark of `backend/src/services/archestra-mark.ts` (`unicode`).
pub const MARK: [&str; 7] = [
    "⠀⠀⠀⢀⣤⣶⣶⣦⡀⠀⠀⠀⠀⠀",
    "⠀⠀⠀⣾⣿⣿⣿⣿⣷⠀⠀⠀⠀⠀",
    "⠀⠀⣸⣿⣿⣿⣿⣿⠇⠀⠀⠀⠀⠀",
    "⠀⢠⣿⣿⣿⣿⣿⡟⠀⠀⠀⠀⠀⠀",
    "⢀⣿⣿⣿⣿⣿⡟⠀⢀⣴⣶⣶⣦⡀",
    "⢸⣿⣿⣿⣿⣿⠁⠀⢿⣿⣿⣿⣿⡇",
    "⠀⠛⠿⠿⠟⠃⠀⠀⠈⠻⠿⠿⠛⠁",
];
const MARK_NAME_ROW: usize = 3;
const MARK_TAGLINE_ROW: usize = 4;
const MARK_GAP: &str = "     ";
pub const TAGLINE: &str = "Secure access to your AI tools";
/// The product's own name: only it shows the mark.
pub const PRODUCT_NAME: &str = "Archestra";

/// The lines above the rows: the mark with the name and the tagline, or a
/// white-label name alone. A blank line follows.
pub fn header(app_name: &str, palette: &Palette) -> Vec<String> {
    let p = palette;
    let mut lines = Vec::new();
    if app_name == PRODUCT_NAME {
        for (index, art) in MARK.iter().enumerate() {
            let text = match index {
                MARK_NAME_ROW => format!("{MARK_GAP}{}{app_name}{}", p.title, p.reset),
                MARK_TAGLINE_ROW => format!("{MARK_GAP}{}{TAGLINE}{}", p.dim, p.reset),
                _ => String::new(),
            };
            lines.push(format!("{}{art}{}{text}", p.logo, p.reset));
        }
    } else {
        lines.push(format!("{}{app_name}{}", p.title, p.reset));
    }
    lines.push(String::new());
    lines
}

/// The visible width of a line: its characters without escape sequences.
pub fn visible_width(line: &str) -> usize {
    let mut width = 0;
    let mut chars = line.chars();
    while let Some(character) = chars.next() {
        if character == '\x1b' {
            // CSI: ESC [ … final byte in @..~
            if chars.next() == Some('[') {
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
        } else {
            width += 1;
        }
    }
    width
}

/// Writes frames to the alternate screen, each as a change from the last.
#[derive(Debug, Default)]
pub struct Renderer {
    shown: Vec<String>,
    size: (usize, usize),
}

impl Renderer {
    /// The bytes that turn the last frame into `lines` on a terminal of
    /// `height` rows and `width` columns. A frame taller than the terminal
    /// loses lines at the top: the mark leaves first, the rows and keys stay.
    pub fn draw(&mut self, lines: &[String], height: usize, width: usize) -> Vec<u8> {
        let mut out = String::new();
        // A resized terminal may have moved what it showed: start afresh.
        if self.size != (height, width) {
            if !self.shown.is_empty() {
                out.push_str("\x1b[H\x1b[2J");
                self.shown.clear();
            }
            self.size = (height, width);
        }
        let skip = lines.len().saturating_sub(height.max(1));
        let view: Vec<String> = lines[skip..].to_vec();
        for (index, line) in view.iter().enumerate() {
            let old = self.shown.get(index);
            // A line not on screen yet is blank: the screen starts cleared.
            if old.map_or(line.is_empty(), |old| old == line) {
                continue;
            }
            let row = index + 1;
            match old {
                Some(old)
                    if !old.is_empty()
                        && line.starts_with(old.as_str())
                        && visible_width(old) < width =>
                {
                    let column = visible_width(old) + 1;
                    out.push_str(&format!("\x1b[{row};{column}H{}", &line[old.len()..]));
                }
                _ => out.push_str(&format!("\x1b[{row};1H\x1b[2K{line}")),
            }
        }
        for index in view.len()..self.shown.len() {
            out.push_str(&format!("\x1b[{};1H\x1b[2K", index + 1));
        }
        // The cursor rests under the frame.
        out.push_str(&format!("\x1b[{};1H", (view.len() + 1).min(height.max(1))));
        self.shown = view;
        out.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(list: &[&str]) -> Vec<String> {
        list.iter().map(|line| (*line).to_owned()).collect()
    }

    #[test]
    fn writes_only_what_changed_and_appends_dots() {
        let mut renderer = Renderer::default();
        let first = renderer.draw(&lines(&["head", "", "  row"]), 24, 80);
        assert_eq!(
            String::from_utf8(first).unwrap(),
            "\x1b[1;1H\x1b[2Khead\x1b[3;1H\x1b[2K  row\x1b[4;1H"
        );
        let dots = renderer.draw(&lines(&["head", "", "  row\x1b[2m.\x1b[0m"]), 24, 80);
        assert_eq!(
            String::from_utf8(dots).unwrap(),
            "\x1b[3;6H\x1b[2m.\x1b[0m\x1b[4;1H"
        );
        let landed = renderer.draw(&lines(&["head", "", "✓ row"]), 24, 80);
        assert_eq!(
            String::from_utf8(landed).unwrap(),
            "\x1b[3;1H\x1b[2K✓ row\x1b[4;1H"
        );
        let shorter = renderer.draw(&lines(&["head"]), 24, 80);
        assert_eq!(
            String::from_utf8(shorter).unwrap(),
            "\x1b[2;1H\x1b[2K\x1b[3;1H\x1b[2K\x1b[2;1H"
        );
    }

    #[test]
    fn a_short_terminal_keeps_the_bottom() {
        let mut renderer = Renderer::default();
        let out = renderer.draw(&lines(&["a", "b", "c", "d"]), 2, 80);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "\x1b[1;1H\x1b[2Kc\x1b[2;1H\x1b[2Kd\x1b[2;1H"
        );
    }

    #[test]
    fn a_resize_draws_everything_again() {
        let mut renderer = Renderer::default();
        renderer.draw(&lines(&["a", "b"]), 24, 80);
        let out = renderer.draw(&lines(&["a", "b"]), 30, 80);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "\x1b[H\x1b[2J\x1b[1;1H\x1b[2Ka\x1b[2;1H\x1b[2Kb\x1b[3;1H"
        );
    }

    #[test]
    fn measures_text_without_colours() {
        assert_eq!(visible_width("\x1b[1;31m✗ down\x1b[0m"), 6);
        assert_eq!(visible_width(MARK[0]), 14);
    }

    #[test]
    fn shows_the_mark_only_for_the_product_name() {
        let branded = header("Archestra", &Palette::PLAIN);
        assert_eq!(branded.len(), 8);
        assert!(branded[3].ends_with("     Archestra"));
        assert!(branded[4].ends_with(&format!("     {TAGLINE}")));
        assert_eq!(header("Acme AI", &Palette::PLAIN), lines(&["Acme AI", ""]));
    }
}
