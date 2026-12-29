//! The picture of the item in the macOS menu bar: the mark of Archestra
//! alone, as the menu bar wants it, with the badge of the connection in its
//! lower right corner ([`super::badge`]), as the icon of Windows and Linux
//! has it.
//!
//! A menu bar item is drawn in the colour of the menu bar's text: black on
//! a light menu bar, white on a dark one. A template image gets that from
//! the system, but in one colour only, which would take the colour of the
//! badge away. So the picture is the mark in the colour of the text of the
//! menu bar the item is in, with the badge in its own colour, made again
//! when the menu bar turns light or dark.
//!
//! Plain pixels with no OS types, so that every system tests them.

use super::badge;
use super::model::Health;

/// The mark, black with its alpha, at 18 and 36 pixels: 18 points at 1x and
/// 2x. The form of `archestra-tray.pixmaps`; `assets/macos/make-icons.mjs`
/// makes it.
const MARK: &[u8] = include_bytes!("../../assets/macos/menu-bar.pixmaps");

/// The size of the picture in the menu bar, in points.
pub const POINTS: f64 = 18.0;

/// One image of the picture: `size` × `size` pixels from the top row down,
/// each R, G, B, A, the colour not multiplied by the alpha.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub size: usize,
    pub rgba: Vec<u8>,
}

/// The pictures of the item for `health`, one for each scale, on a menu
/// bar that is dark (`dark`) or light, in the faded frame of the pulse of
/// its badge (`faded`) or not.
pub fn images(health: Health, dark: bool, faded: bool) -> Vec<Image> {
    let ink = if dark { 255 } else { 0 };
    marks()
        .into_iter()
        .map(|(size, alpha)| {
            let mut rgba = Vec::with_capacity(size * size * 4);
            for alpha in alpha {
                rgba.extend_from_slice(&[ink, ink, ink, alpha]);
            }
            badge::draw(&mut rgba, size, health, faded);
            Image { size, rgba }
        })
        .collect()
}

/// The images of the mark: their size and the alpha of each pixel. None
/// when the file is not whole.
fn marks() -> Vec<(usize, Vec<u8>)> {
    marks_in(MARK).unwrap_or_default()
}

fn marks_in(bytes: &[u8]) -> Option<Vec<(usize, Vec<u8>)>> {
    let mut images = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let size = usize::from(u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?));
        let runs = u32::from_be_bytes(bytes.get(at + 2..at + 6)?.try_into().ok()?);
        at += 6;
        let mut alpha = Vec::with_capacity(size * size);
        for _ in 0..runs {
            let run = bytes.get(at..at + 5)?;
            alpha.extend(std::iter::repeat_n(run[1], usize::from(run[0])));
            at += 5;
        }
        if alpha.len() != size * size {
            return None;
        }
        images.push((size, alpha));
    }
    (!images.is_empty()).then_some(images)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel(image: &Image, x: usize, y: usize) -> [u8; 4] {
        let at = (y * image.size + x) * 4;
        image.rgba[at..at + 4].try_into().expect("a pixel")
    }

    #[test]
    fn the_mark_is_there_at_1x_and_2x_of_18_points() {
        let marks = marks();
        assert_eq!(
            marks.iter().map(|(size, _)| *size).collect::<Vec<_>>(),
            [18, 36]
        );
        assert_eq!(POINTS, 18.0);
        for (size, alpha) in &marks {
            // A mark with an edge: some pixels full, most clear.
            assert!(alpha.contains(&255), "{size}");
            let clear = alpha.iter().filter(|alpha| **alpha == 0).count();
            assert!(clear > alpha.len() / 2, "{size}");
        }
        assert_eq!(
            marks_in(b"\x00\x02\x00\x00\x00\x01\x03\xff\x00\x00\x00"),
            None
        );
        assert_eq!(marks_in(b""), None);
    }

    /// The mark has the colour of the text of the menu bar, and the badge
    /// keeps its own in the corner: green when connected, red when the
    /// deployment does not answer.
    #[test]
    fn the_mark_follows_the_menu_bar_and_the_badge_keeps_its_colour() {
        for dark in [false, true] {
            let ink = if dark { 255 } else { 0 };
            for health in [Health::Connected, Health::Failed] {
                let images = images(health, dark, false);
                assert_eq!(images.len(), 2);
                for image in &images {
                    assert_eq!(image.rgba.len(), image.size * image.size * 4);
                    // Every pixel of the mark away from the corner is ink.
                    let half = image.size / 2;
                    for y in 0..half {
                        for x in 0..image.size {
                            let [r, g, b, a] = pixel(image, x, y);
                            if a > 0 {
                                assert_eq!([r, g, b], [ink; 3], "{x},{y}");
                            }
                        }
                    }
                    // The badge, in the lower right corner: some of it in
                    // full, in its colour, never the ink.
                    let colour = badge::badge(health).colour;
                    let corner = image.size * 11 / 20;
                    let in_colour = (corner..image.size).any(|y| {
                        (corner..image.size).any(|x| {
                            let [r, g, b, a] = pixel(image, x, y);
                            a == 255
                                && [r, g, b]
                                    .iter()
                                    .zip(colour)
                                    .all(|(of, to)| of.abs_diff(to) <= 48)
                        })
                    });
                    assert!(in_colour, "{health:?} {}", image.size);
                }
            }
        }
    }
}
