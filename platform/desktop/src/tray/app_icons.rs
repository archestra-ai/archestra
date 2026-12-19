//! The logos of the apps, for their lines of the menu: the marks of the
//! Connect page of the web UI, each on its tile as that page draws it, at
//! each size that a menu asks for. `assets/app-logos.mjs` makes the file
//! from the page's own component.
//!
//! Plain data, read the same way on every system: `windows` makes the
//! bitmaps of its menu from it, `freedesktop` the PNG files of the menu on
//! Linux.

/// The file. For each app: the length of its id (1 byte), the id, the
/// length of its images (4 bytes), then the images, in the form of
/// `archestra-tray.pixmaps`: the size (2 bytes), the count of runs
/// (4 bytes), then the runs, a count of equal pixels (1 byte) and the pixel
/// (A, R, G, B). All numbers big-endian.
const LOGOS: &[u8] = include_bytes!("../../assets/app-logos.pixmaps");

use super::badge;
use super::model::{Glyph, Icon, Sign};

/// One image of a logo: `size` × `size` pixels from the top row down, each
/// R, G, B, A, the colour not multiplied by the alpha.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Logo {
    pub size: u32,
    pub rgba: Vec<u8>,
}

/// The logo of the app `app` for an icon of `size` pixels: its image of
/// the smallest size that is at least that large, else its largest, as
/// [`super::icon_image`] picks one. `None`: no logo of that app.
pub fn logo(app: &str, size: u32) -> Option<Logo> {
    logo_in(LOGOS, app, size)
}

fn logo_in(file: &[u8], app: &str, size: u32) -> Option<Logo> {
    let images = images_of(file, app)?;
    let mut fitting: Option<(u32, &[u8])> = None;
    let mut largest: Option<(u32, &[u8])> = None;
    let mut at = 0;
    while at < images.len() {
        let width = u32::from(u16::from_be_bytes(images.get(at..at + 2)?.try_into().ok()?));
        let runs = u32::from_be_bytes(images.get(at + 2..at + 6)?.try_into().ok()?);
        let length = usize::try_from(runs).ok()?.checked_mul(5)?;
        let image = images.get(at + 6..(at + 6).checked_add(length)?)?;
        if width >= size && fitting.is_none_or(|(best, _)| width < best) {
            fitting = Some((width, image));
        }
        if largest.is_none_or(|(best, _)| width > best) {
            largest = Some((width, image));
        }
        at += 6 + length;
    }
    let (size, runs) = fitting.or(largest)?;
    let pixels = (size as usize).pow(2);
    let mut rgba = Vec::with_capacity(pixels * 4);
    for run in runs.chunks_exact(5) {
        for _ in 0..run[0] {
            rgba.extend_from_slice(&[run[2], run[3], run[4], run[1]]);
        }
    }
    (rgba.len() == pixels * 4).then_some(Logo { size, rgba })
}

/// The images of `app` in the file. `None`: not there, or not such a file.
fn images_of<'f>(file: &'f [u8], app: &str) -> Option<&'f [u8]> {
    let mut at = 0;
    while at < file.len() {
        let id_end = at + 1 + usize::from(file[at]);
        let id = file.get(at + 1..id_end)?;
        let length = u32::from_be_bytes(file.get(id_end..id_end + 4)?.try_into().ok()?);
        let end = (id_end + 4).checked_add(usize::try_from(length).ok()?)?;
        let images = file.get(id_end + 4..end)?;
        if id == app.as_bytes() {
            return Some(images);
        }
        at = end;
    }
    None
}

/// The picture of a line of the menu at `size` pixels: the logo of its
/// app, with the sign of its state as a badge in its corner; a sign with no
/// app is the sign alone. `None`: no logo of that app, or nothing to draw.
pub fn picture(icon: Icon, size: u32) -> Option<Logo> {
    match icon {
        Icon {
            glyph: Some(glyph), ..
        } => Some(Logo {
            size,
            rgba: glyph_image(size as usize, glyph),
        }),
        Icon {
            app: Some(app),
            sign,
            faded,
            ..
        } => {
            let mut logo = logo(app, size)?.fitted(size);
            if let Some(sign) = sign {
                badge::draw_sign(&mut logo.rgba, logo.size as usize, sign, faded);
            }
            Some(logo)
        }
        Icon {
            app: None,
            sign: Some(sign),
            faded,
            ..
        } if sign != Sign::Missing => Some(Logo {
            size,
            rgba: badge::sign_image(size as usize, sign, faded),
        }),
        Icon { app: None, .. } => None,
    }
}

/// The grey of a pictogram: readable on a light menu and on a dark one.
/// macOS draws it as a template, in the colour of the text.
const GLYPH_GREY: [u8; 3] = [0x80, 0x80, 0x80];

/// A pictogram at `size` pixels, R, G, B, A from the top row down, in lines
/// with soft edges: a door (an open frame on the right) and an arrow, into
/// it for the log in and out of it, to the left, for the log out; a person
/// for the account.
pub fn glyph_image(size: usize, glyph: Glyph) -> Vec<u8> {
    let s = size as f32;
    let at = |x: f32, y: f32| (x * s, y * s);
    let mut segments: Vec<((f32, f32), (f32, f32))> = Vec::new();
    // Rings: a centre and a radius.
    let mut rings: Vec<((f32, f32), f32)> = Vec::new();
    match glyph {
        Glyph::LogIn | Glyph::LogOut => {
            // The frame of the door: its top, its side and its bottom.
            segments.extend([
                (at(0.55, 0.18), at(0.82, 0.18)),
                (at(0.82, 0.18), at(0.82, 0.82)),
                (at(0.82, 0.82), at(0.55, 0.82)),
            ]);
            // The arrow: its shaft and its head, at the end it points to.
            let (from, to) = if glyph == Glyph::LogIn {
                (0.14, 0.62)
            } else {
                (0.62, 0.14)
            };
            let head = if to > from { -0.16 } else { 0.16 };
            segments.extend([
                (at(from, 0.5), at(to, 0.5)),
                (at(to, 0.5), at(to + head, 0.34)),
                (at(to, 0.5), at(to + head, 0.66)),
            ]);
        }
        Glyph::Account => {
            // A head, and the curve of the shoulders under it.
            rings.push((at(0.5, 0.33), 0.15 * s));
            let steps = 12;
            let point = |i: usize| {
                let angle = std::f32::consts::PI * i as f32 / steps as f32;
                at(0.5 - 0.3 * angle.cos(), 0.84 - 0.28 * angle.sin())
            };
            segments.extend((0..steps).map(|i| (point(i), point(i + 1))));
        }
    }
    let half = (s * 0.055).max(0.75);
    let mut rgba = vec![0u8; size * size * 4];
    for y in 0..size {
        for x in 0..size {
            let p = (x as f32 + 0.5, y as f32 + 0.5);
            let to_rings = rings.iter().map(|(centre, radius)| {
                (((p.0 - centre.0).powi(2) + (p.1 - centre.1).powi(2)).sqrt() - radius).abs()
            });
            let distance = segments
                .iter()
                .map(|(a, b)| to_segment(p, *a, *b))
                .chain(to_rings)
                .fold(f32::MAX, f32::min);
            let cover = (half + 0.5 - distance).clamp(0.0, 1.0);
            if cover > 0.0 {
                let i = (y * size + x) * 4;
                rgba[i..i + 3].copy_from_slice(&GLYPH_GREY);
                rgba[i + 3] = (cover * 255.0).round() as u8;
            }
        }
    }
    rgba
}

/// The distance from `p` to the segment from `a` to `b`.
fn to_segment(p: (f32, f32), a: (f32, f32), b: (f32, f32)) -> f32 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let length = dx * dx + dy * dy;
    let t = if length == 0.0 {
        0.0
    } else {
        (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / length).clamp(0.0, 1.0)
    };
    let (cx, cy) = (a.0 + t * dx, a.1 + t * dy);
    ((p.0 - cx).powi(2) + (p.1 - cy).powi(2)).sqrt()
}

impl Logo {
    /// The logo at `size` pixels, made smaller when it is larger: each new
    /// pixel is the mean of the pixels it covers. Never made larger, which
    /// blurs it.
    pub fn fitted(self, size: u32) -> Self {
        if size == 0 || size >= self.size {
            return self;
        }
        let (from, to) = (self.size as usize, size as usize);
        let mut rgba = Vec::with_capacity(to * to * 4);
        for y in 0..to {
            for x in 0..to {
                rgba.extend_from_slice(&self.mean(
                    (x * from, (x + 1) * from),
                    (y * from, (y + 1) * from),
                    to,
                ));
            }
        }
        Self { size, rgba }
    }

    /// The mean pixel of a rectangle, whose edges are in pixels times
    /// `unit`. The colours weigh as much as their alpha: a clear pixel has
    /// no colour to give.
    fn mean(
        &self,
        (left, right): (usize, usize),
        (top, bottom): (usize, usize),
        unit: usize,
    ) -> [u8; 4] {
        let side = self.size as usize;
        // How much of the pixel `at` lies between `from` and `to`.
        let share =
            |at: usize, from: usize, to: usize| ((at + 1) * unit).min(to) - (at * unit).max(from);
        let (mut colour, mut alpha, mut area) = ([0u64; 3], 0u64, 0u64);
        for y in top / unit..bottom.div_ceil(unit) {
            for x in left / unit..right.div_ceil(unit) {
                let weight = (share(x, left, right) * share(y, top, bottom)) as u64;
                let pixel = &self.rgba[(y * side + x) * 4..][..4];
                let opaque = weight * u64::from(pixel[3]);
                for (sum, value) in colour.iter_mut().zip(pixel) {
                    *sum += opaque * u64::from(*value);
                }
                alpha += opaque;
                area += weight;
            }
        }
        if alpha == 0 {
            return [0; 4];
        }
        let rounded = |sum: u64, by: u64| ((sum + by / 2) / by) as u8;
        [
            rounded(colour[0], alpha),
            rounded(colour[1], alpha),
            rounded(colour[2], alpha),
            rounded(alpha, area),
        ]
    }

    /// The pixels as a 32-bit bitmap of Windows with alpha: the rows from
    /// the bottom up, as a bitmap of Windows has them, each pixel B, G, R,
    /// A, the colour multiplied by the alpha, as a menu blends it.
    #[cfg(any(windows, test))]
    pub fn premultiplied_bgra(&self) -> Vec<u8> {
        let scaled =
            |value: u8, alpha: u8| ((u32::from(value) * u32::from(alpha) + 127) / 255) as u8;
        self.rgba
            .chunks_exact((self.size as usize * 4).max(4))
            .rev()
            .flat_map(|row| row.chunks_exact(4))
            .flat_map(|pixel| {
                let alpha = pixel[3];
                [
                    scaled(pixel[2], alpha),
                    scaled(pixel[1], alpha),
                    scaled(pixel[0], alpha),
                    alpha,
                ]
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::apps::listed_ids;
    use crate::tray::look;

    /// The sizes of the file: the small icon of Windows at each scale from
    /// 100% to 300%.
    const SIZES: [u32; 8] = [16, 20, 24, 28, 32, 36, 40, 48];

    #[test]
    fn every_app_has_a_logo_at_every_size() {
        for id in listed_ids() {
            for size in SIZES {
                let logo = logo(id, size).unwrap_or_else(|| panic!("{id} at {size}"));
                assert_eq!(logo.size, size, "{id}");
                assert_eq!(logo.rgba.len(), (size * size * 4) as usize);
                let pixel = |x: u32, y: u32| &logo.rgba[((y * size + x) * 4) as usize..][..4];
                // A mark on a tile with round corners, or a shape of its
                // own: the corner is clear, the middle is not, and a clear
                // pixel has no colour.
                assert_eq!(pixel(0, 0), [0, 0, 0, 0], "{id} at {size}");
                assert_eq!(pixel(size / 2, size / 2)[3], 255, "{id} at {size}");
                // Not one flat square: a mark is drawn on it.
                let colours: std::collections::HashSet<&[u8]> = logo.rgba.chunks_exact(4).collect();
                assert!(colours.len() > 8, "{id} at {size}");
            }
        }
        // The file holds the lines of the list and no other.
        let mut ids = Vec::new();
        let mut at = 0;
        while at < LOGOS.len() {
            let id_end = at + 1 + usize::from(LOGOS[at]);
            ids.push(std::str::from_utf8(&LOGOS[at + 1..id_end]).expect("an id"));
            let length = u32::from_be_bytes(LOGOS[id_end..id_end + 4].try_into().expect("4"));
            at = id_end + 4 + length as usize;
        }
        assert_eq!(ids, listed_ids().collect::<Vec<_>>());
    }

    /// The small icon of a menu comes from an image of its own size at
    /// each scale that Windows offers up to 300%.
    #[test]
    fn the_logo_has_an_image_of_the_exact_size_at_each_scale() {
        for dpi in [96, 120, 144, 168, 192, 216, 240, 288] {
            let size = look::scaled(16, dpi) as u32;
            assert_eq!(logo("codex", size).expect("a logo").size, size, "{dpi}");
        }
    }

    #[test]
    fn a_size_between_two_takes_the_next_larger_image() {
        let picked: Vec<u32> = [1, 16, 17, 22, 30, 41, 48, 49, 300]
            .into_iter()
            .map(|size| logo("claude-code", size).expect("a logo").size)
            .collect();
        assert_eq!(picked, [16, 16, 20, 24, 32, 48, 48, 48, 48]);
        // Two apps of one maker have one mark; the others their own.
        assert_eq!(logo("claude-code", 24), logo("claude-desktop", 24));
        assert_ne!(logo("claude-code", 24), logo("codex", 24));
    }

    /// Two apps, the first with images of 1 and 2 pixels.
    fn small_file() -> Vec<u8> {
        let mut file = vec![1, b'a'];
        let images: &[u8] = &[
            0, 1, 0, 0, 0, 1, 1, 255, 10, 20, 30, // 1 pixel
            0, 2, 0, 0, 0, 2, 3, 128, 1, 2, 3, 1, 0, 0, 0, 0, // 3 + 1 pixels
        ];
        file.extend((images.len() as u32).to_be_bytes());
        file.extend(images);
        file.extend([2, b'b', b'c', 0, 0, 0, 11, 0, 1, 0, 0, 0, 1, 1, 9, 8, 7, 6]);
        file
    }

    #[test]
    fn the_file_is_read_as_it_is_written() {
        let file = small_file();
        assert_eq!(
            logo_in(&file, "a", 1),
            Some(Logo {
                size: 1,
                rgba: vec![10, 20, 30, 255],
            })
        );
        assert_eq!(
            logo_in(&file, "a", 2),
            Some(Logo {
                size: 2,
                rgba: vec![1, 2, 3, 128, 1, 2, 3, 128, 1, 2, 3, 128, 0, 0, 0, 0],
            })
        );
        assert_eq!(logo_in(&file, "a", 9).map(|logo| logo.size), Some(2));
        assert_eq!(
            logo_in(&file, "bc", 1).map(|logo| logo.rgba),
            Some(vec![8, 7, 6, 9])
        );
        assert_eq!(logo_in(&file, "b", 1), None);
        assert_eq!(logo_in(&file, "", 1), None);
    }

    #[test]
    fn a_wrong_file_has_no_logo() {
        let file = small_file();
        assert_eq!(logo_in(b"", "a", 1), None);
        assert_eq!(logo_in(b"not a file of logos", "a", 1), None);
        assert_eq!(logo("no-such-app", 16), None);
        // Cut anywhere, the file gives a logo that is whole or none: the
        // second app is whole only in the whole file.
        for end in 0..file.len() {
            assert_eq!(logo_in(&file[..end], "bc", 1), None, "{end}");
        }
        // Runs that do not fill the image: two pixels and one, not four.
        let mut short = file.clone();
        short[23] = 2;
        assert_eq!(logo_in(&short, "a", 2), None);
        // An app with no image.
        assert_eq!(logo_in(&[1, b'a', 0, 0, 0, 0], "a", 1), None);
    }

    #[test]
    fn a_logo_is_made_smaller_by_the_mean_of_its_pixels_and_never_larger() {
        // Left half red, right half clear: at half the size, the same.
        let red = [255, 0, 0, 255];
        let clear = [0, 0, 0, 0];
        let rgba: Vec<u8> = (0..16)
            .flat_map(|index| if index % 4 < 2 { red } else { clear })
            .collect();
        let logo = Logo { size: 4, rgba };
        assert_eq!(
            logo.clone().fitted(2).rgba,
            [red, clear, red, clear].concat()
        );
        // At one pixel: red, half there. The clear half gives no colour.
        assert_eq!(logo.clone().fitted(1).rgba, [255, 0, 0, 128]);
        // At three pixels of four, the middle column covers both halves.
        let three = logo.clone().fitted(3);
        assert_eq!(three.size, 3);
        assert_eq!(&three.rgba[..12], [red, [255, 0, 0, 128], clear].concat());
        assert_eq!(logo.clone().fitted(4), logo);
        assert_eq!(logo.clone().fitted(9), logo);
        assert_eq!(logo.clone().fitted(0), logo);
        // A real one, for a scale between two of Windows: every pixel of
        // the tile stays opaque.
        let fitted = super::logo("cursor", 18).expect("a logo").fitted(18);
        assert_eq!((fitted.size, fitted.rgba.len()), (18, 18 * 18 * 4));
        assert_eq!(fitted.rgba[(9 * 18 + 9) * 4 + 3], 255);
        assert!(fitted.rgba[3] < 32, "the corner stays round");
    }

    /// The picture of a line: the logo of its app with the sign of its
    /// state in its corner, or the sign alone. A line with no app and no
    /// sign has none.
    #[test]
    fn the_picture_of_a_line_is_its_logo_with_the_sign_of_its_state() {
        // One sign for each colour: [`Sign::Reached`] looks as
        // [`Sign::Off`], [`Sign::ConnectFailed`] as [`Sign::Failed`], and
        // [`Sign::Needs`] as [`Sign::Working`] in its full frame.
        const SIGNS: [Sign; 5] = [
            Sign::On,
            Sign::Off,
            Sign::Working,
            Sign::Failed,
            Sign::Missing,
        ];
        for size in SIZES {
            let plain = picture(Icon::app("claude-code"), size).expect("the logo");
            assert_eq!(plain, logo("claude-code", size).expect("the logo"));
            let mut seen = vec![plain.rgba.clone()];
            for sign in SIGNS {
                let icon = Icon {
                    sign: Some(sign),
                    ..Icon::app("claude-code")
                };
                let signed = picture(icon, size).expect("the logo with its sign");
                assert_eq!(signed.size, size);
                // Each state has a picture of its own.
                assert!(!seen.contains(&signed.rgba), "{sign:?} at {size}");
                seen.push(signed.rgba);

                let alone = picture(Icon::sign(sign), size);
                if sign == Sign::Missing {
                    // A faint logo is the sign of an app that is not on
                    // this computer: with no logo, nothing.
                    assert_eq!(alone, None);
                } else {
                    let alone = alone.expect("the sign alone");
                    assert_eq!(alone.size, size);
                    assert_eq!(alone.rgba, badge::sign_image(size as usize, sign, false));
                    assert!(!seen.contains(&alone.rgba), "{sign:?} alone at {size}");
                    seen.push(alone.rgba);
                }
            }
        }
        let none = Icon {
            glyph: None,
            app: None,
            sign: None,
            faded: false,
        };
        assert_eq!(picture(none, 16), None);
        assert_eq!(picture(Icon::app("no-such-app"), 16), None);
    }

    #[test]
    fn the_bitmap_of_a_menu_has_its_colours_multiplied_by_the_alpha() {
        let logo = Logo {
            size: 2,
            rgba: vec![
                10, 20, 30, 255, // opaque: as it is
                255, 128, 0, 128, // half
                200, 100, 50, 0, // clear: black
                255, 255, 255, 1,
            ],
        };
        assert_eq!(
            logo.premultiplied_bgra(),
            [
                // The bottom row first.
                0, 0, 0, 0, //
                1, 1, 1, 1, //
                30, 20, 10, 255, // B, G, R, A
                0, 64, 128, 128,
            ]
        );
        // No colour is more than its alpha: what AlphaBlend asks for.
        let real = super::logo("kimi-code", 20).expect("a logo");
        let bitmap = real.premultiplied_bgra();
        assert_eq!(bitmap.len(), 20 * 20 * 4);
        assert!(
            bitmap
                .chunks_exact(4)
                .all(|pixel| pixel[..3].iter().all(|colour| *colour <= pixel[3]))
        );
        // The blue dot of the mark is in the upper right of the logo: in
        // the bitmap its row is among the last ones.
        let blue = |pixel: &[u8]| pixel[0] > 200 && pixel[2] < 100 && pixel[3] == 255;
        let rows: Vec<usize> = (0..20)
            .filter(|row| bitmap[row * 80..(row + 1) * 80].chunks_exact(4).any(blue))
            .collect();
        assert!(
            !rows.is_empty() && rows.iter().all(|row| *row >= 10),
            "{rows:?}"
        );
    }

    /// Each pictogram has lines and soft edges, and no two are the same:
    /// the arrow of the log in points into the door, the log out's away.
    #[test]
    fn the_pictograms_are_drawn_and_tell_apart() {
        let size = 32;
        let images: Vec<Vec<u8>> = [Glyph::LogIn, Glyph::LogOut, Glyph::Account]
            .into_iter()
            .map(|glyph| glyph_image(size, glyph))
            .collect();
        for image in &images {
            let alphas: Vec<u8> = image.chunks(4).map(|pixel| pixel[3]).collect();
            assert!(alphas.contains(&255));
            assert!(alphas.iter().any(|alpha| *alpha > 0 && *alpha < 255));
        }
        assert_ne!(images[0], images[1]);
        assert_ne!(images[1], images[2]);
        // The tip of each arrow is where its lines meet: inside the door
        // (right of the middle) for the log in, at the left for the log out.
        let alpha = |image: &[u8], x: usize, y: usize| image[(y * size + x) * 4 + 3];
        assert!(alpha(&images[0], 19, 16) > alpha(&images[0], 5, 11));
        assert!(alpha(&images[1], 5, 16) > alpha(&images[1], 19, 11));
        assert_eq!(
            picture(Icon::glyph(Glyph::Account), 16).map(|logo| logo.size),
            Some(16)
        );
    }
}
