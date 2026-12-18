//! The badge of the tray icon: a dot in the lower right corner of the logo
//! that shows the connection to Archestra ([`Health`]) before the menu
//! opens. Green: connected. Grey: no connection yet. Red with a white
//! mark: the Archestra of the context does not answer.
//!
//! Plain pixels with no OS types, so that every system tests the drawing.
//! Windows takes the image of the `.ico` with the badge
//! ([`badged_dib`]), Linux the pixmaps of the item ([`badged_argb`]).

use super::model::{Health, Sign};

/// How the badge of a state looks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Badge {
    /// Red, green, blue.
    pub colour: [u8; 3],
    /// A white exclamation mark in it: the state is not told by the colour
    /// alone.
    pub mark: bool,
    /// A ring, with nothing in it: "off" is not told by the colour alone.
    pub hollow: bool,
    /// The ring has a gap at the top right, as a spinner: work in
    /// progress, told by its shape and not by the colour alone.
    pub arc: bool,
}

const GREEN: [u8; 3] = [0x2d, 0xb5, 0x4e];
const GREY: [u8; 3] = [0x8e, 0x8e, 0x93];
const RED: [u8; 3] = [0xe5, 0x48, 0x4d];
const BLUE: [u8; 3] = [0x3b, 0x82, 0xf6];
const AMBER: [u8; 3] = [0xe0, 0x9a, 0x1a];

/// The badge of a state. Mid tones, which read on a light and on a dark
/// taskbar.
pub fn badge(health: Health) -> Badge {
    let (colour, mark) = match health {
        Health::Connected => (GREEN, false),
        Health::NotConnected | Health::Connecting => (GREY, false),
        Health::Failed => (RED, true),
    };
    Badge {
        colour,
        mark,
        hollow: false,
        arc: false,
    }
}

/// The badge of the state of a line of the menu, in the colours of the
/// badge of the tray icon. Mid tones, which read on a light and on a dark
/// menu. `None`: [`Sign::Missing`], which is no badge (the logo is faint).
pub fn sign_badge(sign: Sign) -> Option<Badge> {
    let (colour, mark, hollow) = match sign {
        Sign::On => (GREEN, false, false),
        Sign::Off => (GREY, false, true),
        Sign::Reached => (GREEN, false, true),
        Sign::Working => (BLUE, false, true),
        Sign::Needs => (AMBER, true, false),
        Sign::Failed => (RED, true, false),
        Sign::Missing => return None,
    };
    Some(Badge {
        colour,
        mark,
        hollow,
        arc: sign == Sign::Working,
    })
}

/// Where a badge is on an image, in pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Place {
    centre: f32,
    radius: f32,
    /// The image is cleared up to here around the centre.
    clear: f32,
}

/// The badge in the lower right corner of an icon of `size` pixels. The
/// dot is a little less than half as wide as the icon: 7 pixels at 16, 11
/// at 24. Larger, it hides the mark of the logo.
fn corner(size: usize) -> Place {
    let side = size as f32;
    let radius = side * RADIUS;
    Place {
        centre: side - radius,
        radius,
        clear: radius + (side * 0.07).max(1.0),
    }
}

/// Draws the badge of `health` on an image of `size` × `size` pixels:
/// RGBA with straight alpha, the top row first. The logo is cleared in a
/// ring around the dot, so that the dot stands apart from the tile on any
/// taskbar.
pub fn draw(rgba: &mut [u8], size: usize, health: Health) {
    paint(rgba, size, badge(health), corner(size));
}

/// Draws the badge of `sign` on the logo of a line of the menu, as
/// [`draw`] does on the tray icon. [`Sign::Missing`] has no badge: the
/// logo is made faint, as the line of a thing that is not there.
pub fn draw_sign(rgba: &mut [u8], size: usize, sign: Sign) {
    match sign_badge(sign) {
        Some(badge) => paint(rgba, size, badge, corner(size)),
        None => {
            for pixel in rgba.chunks_exact_mut(4) {
                pixel[3] = ((u32::from(pixel[3]) * FAINT + 127) / 255) as u8;
            }
        }
    }
}

/// How much of a logo stays on the line of a thing that is not there, of
/// 255.
const FAINT: u32 = 102;

/// The sign alone, for a line with no logo: `size` × `size` pixels, RGBA
/// with straight alpha, the top row first. The dot is in the middle, and a
/// little more than half as wide as the icon, as the bullet of a line.
/// [`Sign::Missing`] is a clear image.
pub fn sign_image(size: usize, sign: Sign) -> Vec<u8> {
    let mut rgba = vec![0; size * size * 4];
    if let Some(badge) = sign_badge(sign) {
        let side = size as f32;
        let place = Place {
            centre: side / 2.0,
            radius: side * ALONE,
            clear: 0.0,
        };
        paint(&mut rgba, size, badge, place);
    }
    rgba
}

/// The radius of a sign alone, as a part of the side of its icon.
const ALONE: f32 = 0.3;

/// How wide the line of a ring is, as a part of its radius.
const RING: f32 = 0.42;

fn paint(rgba: &mut [u8], size: usize, badge: Badge, place: Place) {
    if size == 0 || rgba.len() != size * size * 4 {
        return;
    }
    let Place {
        centre,
        radius,
        clear: ring,
    } = place;
    let inner = if badge.hollow {
        radius * (1.0 - RING)
    } else {
        -1.0
    };
    for y in 0..size {
        for x in 0..size {
            let (mut clear, mut dot, mut mark) = (0.0_f32, 0.0_f32, 0.0_f32);
            // 4 × 4 samples in each pixel: smooth edges at every size.
            for sample in 0..16 {
                let at_x = x as f32 + (sample % 4) as f32 / 4.0 + 0.125 - centre;
                let at_y = y as f32 + (sample / 4) as f32 / 4.0 + 0.125 - centre;
                let distance = (at_x * at_x + at_y * at_y).sqrt();
                if distance <= ring {
                    clear += 1.0;
                }
                // A spinner leaves the quarter at the top right open.
                let gap = badge.arc && at_x > 0.0 && at_y < 0.0;
                if distance <= radius && distance > inner && !gap {
                    dot += 1.0;
                    if badge.mark && in_mark(at_x / radius, at_y / radius) {
                        mark += 1.0;
                    }
                }
            }
            let (clear, dot, mark) = (clear / 16.0, dot / 16.0, mark / 16.0);
            if clear == 0.0 && dot == 0.0 {
                continue;
            }
            let pixel = &mut rgba[(y * size + x) * 4..(y * size + x) * 4 + 4];
            // The logo under the ring goes, then the dot and its mark come
            // over what is left.
            let mut colour = [
                f32::from(pixel[0]),
                f32::from(pixel[1]),
                f32::from(pixel[2]),
            ];
            let mut alpha = f32::from(pixel[3]) / 255.0 * (1.0 - clear);
            let dot_colour = badge.colour.map(f32::from);
            for (over, cover) in [(dot_colour, dot), ([255.0; 3], mark)] {
                let out = cover + alpha * (1.0 - cover);
                if out > 0.0 {
                    for channel in 0..3 {
                        colour[channel] =
                            (over[channel] * cover + colour[channel] * alpha * (1.0 - cover)) / out;
                    }
                }
                alpha = out;
            }
            for channel in 0..3 {
                pixel[channel] = colour[channel].round().clamp(0.0, 255.0) as u8;
            }
            pixel[3] = (alpha * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

/// The radius of the dot, as a part of the side of the icon.
const RADIUS: f32 = 0.22;

/// The exclamation mark, in a dot of radius 1 around (0, 0): a bar, and a
/// point under it.
fn in_mark(x: f32, y: f32) -> bool {
    let bar = x.abs() <= 0.17 && (-0.62..=0.14).contains(&y);
    let point = x * x + (y - 0.5) * (y - 0.5) <= 0.21 * 0.21;
    bar || point
}

/// The pixmap of a StatusNotifierItem (`size` × `size` pixels, ARGB in
/// network byte order) with the badge of `health`.
#[cfg(any(target_os = "linux", test))]
pub fn badged_argb(argb: &[u8], size: usize, health: Health) -> Vec<u8> {
    let mut rgba: Vec<u8> = argb
        .chunks_exact(4)
        .flat_map(|pixel| [pixel[1], pixel[2], pixel[3], pixel[0]])
        .collect();
    draw(&mut rgba, size, health);
    rgba.chunks_exact(4)
        .flat_map(|pixel| [pixel[3], pixel[0], pixel[1], pixel[2]])
        .collect()
}

/// The length of the header of an image in an `.ico` that is no PNG.
const DIB_HEADER: usize = 40;

/// The pixels of an image of an `.ico` file (a 32-bit image of the
/// resource format: the header, the pixels as BGRA from the bottom row up,
/// then the mask) as RGBA from the top row down, with the width of the
/// image. `None`: not such an image (a PNG, or fewer colours).
pub fn dib_rgba(image: &[u8]) -> Option<(usize, Vec<u8>)> {
    let long =
        |at: usize| Some(u32::from_le_bytes(image.get(at..at + 4)?.try_into().ok()?) as usize);
    let word = |at: usize| Some(u16::from_le_bytes(image.get(at..at + 2)?.try_into().ok()?));
    let size = long(4)?;
    // The height counts the mask too. 32 bits a pixel, not compressed.
    if long(0)? != DIB_HEADER || long(8)? != size * 2 || word(14)? != 32 || long(16)? != 0 {
        return None;
    }
    let pixels = size.checked_mul(size)?.checked_mul(4)?;
    let mask_row = size.div_ceil(32) * 4;
    if size == 0 || image.len() != DIB_HEADER + pixels + mask_row * size {
        return None;
    }
    let mut rgba = vec![0; pixels];
    for y in 0..size {
        let from = DIB_HEADER + (size - 1 - y) * size * 4;
        for x in 0..size {
            let bgra = &image[from + x * 4..from + x * 4 + 4];
            rgba[(y * size + x) * 4..(y * size + x) * 4 + 4]
                .copy_from_slice(&[bgra[2], bgra[1], bgra[0], bgra[3]]);
        }
    }
    Some((size, rgba))
}

/// An image of an `.ico` file ([`dib_rgba`]) with the badge of `health`.
/// `None`: not such an image.
#[cfg(any(windows, test))]
pub fn badged_dib(image: &[u8], health: Health) -> Option<Vec<u8>> {
    let (size, mut rgba) = dib_rgba(image)?;
    let pixels = rgba.len();
    let mask_row = size.div_ceil(32) * 4;
    draw(&mut rgba, size, health);
    let mut out = image[..DIB_HEADER].to_vec();
    out.resize(image.len(), 0);
    for y in 0..size {
        let to = DIB_HEADER + (size - 1 - y) * size * 4;
        let mask = DIB_HEADER + pixels + (size - 1 - y) * mask_row;
        for x in 0..size {
            let pixel = &rgba[(y * size + x) * 4..(y * size + x) * 4 + 4];
            out[to + x * 4..to + x * 4 + 4]
                .copy_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
            // The mask says which pixels are clear, for a reader that does
            // not know the alpha.
            if pixel[3] == 0 {
                out[mask + x / 8] |= 0x80 >> (x % 8);
            }
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A dark, opaque tile: what the logo is under the badge.
    fn tile(size: usize) -> Vec<u8> {
        [0x11, 0x11, 0x11, 0xff].repeat(size * size)
    }

    fn pixel(rgba: &[u8], size: usize, x: usize, y: usize) -> [u8; 4] {
        rgba[(y * size + x) * 4..(y * size + x) * 4 + 4]
            .try_into()
            .expect("a pixel")
    }

    const ALL: [Health; 4] = [
        Health::NotConnected,
        Health::Connecting,
        Health::Connected,
        Health::Failed,
    ];

    #[test]
    fn each_state_has_a_dot_of_its_colour_in_the_lower_right_corner() {
        // The sizes of the small icon of Windows from 100% to 300%, and of
        // the panels of Linux.
        for size in [16, 20, 22, 24, 32, 40, 48, 64] {
            for health in ALL {
                let mut image = tile(size);
                draw(&mut image, size, health);
                let badge = badge(health);
                // The middle of the dot, a little to its left: beside the
                // mark of a failure.
                let centre = size - (size as f32 * RADIUS).round() as usize;
                let beside = centre - (size as f32 * RADIUS * 0.6).round() as usize;
                let [r, g, b, a] = pixel(&image, size, beside, centre);
                assert_eq!(([r, g, b], a), (badge.colour, 255), "{size} {health:?}");
                // The rest of the logo is as it was.
                assert_eq!(pixel(&image, size, 0, 0), [0x11, 0x11, 0x11, 0xff]);
                assert_eq!(
                    pixel(&image, size, size / 4, size / 4),
                    [0x11, 0x11, 0x11, 0xff]
                );
                // A clear ring keeps the dot apart from the tile: on the
                // way from the middle of the icon to the dot, the tile
                // thins out before the dot begins.
                let diagonal: Vec<u8> = (size / 4..centre)
                    .map(|at| pixel(&image, size, at, at)[3])
                    .collect();
                assert!(
                    diagonal.iter().any(|alpha| *alpha < 0xc0),
                    "{size} {health:?}: {diagonal:?}"
                );
            }
        }
    }

    #[test]
    fn the_states_differ_and_a_failure_has_a_white_mark() {
        let drawn = |health| {
            let mut image = tile(24);
            draw(&mut image, 24, health);
            image
        };
        assert_ne!(drawn(Health::Connected), drawn(Health::Failed));
        assert_ne!(drawn(Health::Connected), drawn(Health::NotConnected));
        assert_ne!(drawn(Health::Failed), drawn(Health::NotConnected));
        // No connection yet, with a context or with none: the same dot.
        assert_eq!(drawn(Health::Connecting), drawn(Health::NotConnected));

        // The mark is in the middle column of the dot, at every size.
        for size in [16, 20, 24, 32, 48] {
            let mut image = tile(size);
            draw(&mut image, size, Health::Failed);
            let centre = size as f32 - size as f32 * RADIUS;
            let column = centre.floor() as usize;
            let white = (0..size)
                .filter(|y| {
                    let [r, g, b, _] = pixel(&image, size, column, *y);
                    r > 0xf0 && g > 0xc0 && b > 0xc0
                })
                .count();
            assert!(white >= 2, "{size}: {white}");
            let mut connected = tile(size);
            draw(&mut connected, size, Health::Connected);
            let white = (0..size)
                .filter(|y| pixel(&connected, size, column, *y)[0] > 0xf0)
                .count();
            assert_eq!(white, 0, "{size}");
        }
    }

    const SIGNS: [Sign; 6] = [
        Sign::On,
        Sign::Off,
        Sign::Reached,
        Sign::Working,
        Sign::Needs,
        Sign::Failed,
    ];

    /// The sign of a line with no logo: a dot of its colour in the middle
    /// of a clear image, a ring for "off" and for "signed out", and no two
    /// alike.
    #[test]
    fn a_sign_alone_is_a_dot_in_the_middle_of_a_clear_image() {
        for size in [16, 20, 24, 28, 32, 36, 40, 48] {
            let images: Vec<Vec<u8>> = SIGNS.map(|sign| sign_image(size, sign)).to_vec();
            for (sign, image) in SIGNS.iter().zip(&images) {
                let badge = sign_badge(*sign).expect("a badge");
                assert_eq!(image.len(), size * size * 4);
                // Clear corners: the menu shows through.
                assert_eq!(pixel(image, size, 0, 0)[3], 0, "{size} {sign:?}");
                assert_eq!(pixel(image, size, size - 1, size - 1)[3], 0);
                // On the line of the ring, left of the middle: the colour.
                let radius = size as f32 * ALONE;
                let at = (size as f32 / 2.0 - radius * (1.0 - RING / 2.0)).round() as usize;
                let [r, g, b, a] = pixel(image, size, at, size / 2);
                assert_eq!([r, g, b], badge.colour, "{size} {sign:?}");
                assert!(a > 0x80, "{size} {sign:?}: {a}");
                // The middle: clear in a ring, and full in a dot.
                let middle = pixel(image, size, size / 2, size / 2)[3];
                assert_eq!(middle == 0, badge.hollow, "{size} {sign:?}: {middle}");
            }
            for (index, image) in images.iter().enumerate() {
                assert!(images[index + 1..].iter().all(|other| other != image));
            }
        }
        // Nothing to draw for a thing that is not there.
        assert!(sign_image(16, Sign::Missing).iter().all(|byte| *byte == 0));
    }

    /// Work in progress is a spinner: a blue ring open at the top right,
    /// where every other ring is closed.
    #[test]
    fn work_in_progress_is_a_ring_with_a_gap() {
        for size in [16, 24, 32, 48] {
            let radius = size as f32 * ALONE;
            let on_ring = radius * (1.0 - RING / 2.0);
            let middle = size as f32 / 2.0;
            // On the line of the ring, at 45° in each quarter.
            let at = |dx: f32, dy: f32| {
                let step = on_ring * std::f32::consts::FRAC_1_SQRT_2;
                (
                    (middle + dx * step).floor() as usize,
                    (middle + dy * step).floor() as usize,
                )
            };
            let working = sign_image(size, Sign::Working);
            let (x, y) = at(1.0, -1.0);
            assert_eq!(pixel(&working, size, x, y)[3], 0, "{size}: the gap");
            for (dx, dy) in [(-1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
                let (x, y) = at(dx, dy);
                assert!(pixel(&working, size, x, y)[3] > 0x80, "{size}: the ring");
            }
            // A ring that is no spinner is closed.
            let off = sign_image(size, Sign::Off);
            let (x, y) = at(1.0, -1.0);
            assert!(pixel(&off, size, x, y)[3] > 0x80, "{size}: closed");
        }
    }

    /// The sign on a logo is the badge of the tray icon; a logo of a thing
    /// that is not there is faint, with no badge.
    #[test]
    fn a_sign_on_a_logo_is_a_badge_in_its_corner() {
        for size in [16, 24, 32, 48] {
            let mut on = tile(size);
            draw_sign(&mut on, size, Sign::On);
            let mut connected = tile(size);
            draw(&mut connected, size, Health::Connected);
            assert_eq!(on, connected, "{size}");

            // A ring: the menu shows through its middle.
            let mut off = tile(size);
            draw_sign(&mut off, size, Sign::Off);
            let centre = (size as f32 - size as f32 * RADIUS) as usize;
            assert!(pixel(&off, size, centre, centre)[3] < 0x40, "{size}");
            assert_eq!(pixel(&off, size, 0, 0), [0x11, 0x11, 0x11, 0xff]);

            let mut missing = tile(size);
            draw_sign(&mut missing, size, Sign::Missing);
            assert!(
                missing
                    .chunks_exact(4)
                    .all(|pixel| pixel == [0x11, 0x11, 0x11, 102])
            );
        }
    }

    #[test]
    fn an_image_of_the_wrong_length_is_left_alone() {
        let mut image = vec![7; 10];
        draw(&mut image, 16, Health::Failed);
        assert_eq!(image, vec![7; 10]);
        draw(&mut [], 0, Health::Failed);
    }

    #[test]
    fn the_pixmap_of_linux_keeps_its_byte_order() {
        // One opaque dark pixel as A, R, G, B.
        let argb = [0xff, 0x11, 0x22, 0x33].repeat(24 * 24);
        let badged = badged_argb(&argb, 24, Health::Connected);
        assert_eq!(badged.len(), argb.len());
        assert_eq!(&badged[..4], &[0xff, 0x11, 0x22, 0x33]);
        let last = &badged[(19 * 24 + 16) * 4..(19 * 24 + 16) * 4 + 4];
        assert_eq!(last, &[0xff, 0x2d, 0xb5, 0x4e]);
    }

    #[test]
    fn the_images_of_the_icon_file_take_the_badge() {
        const ICO: &[u8] = include_bytes!("../../assets/archestra.ico");
        for size in [16_u32, 20, 24, 32, 48] {
            let (width, image) = crate::tray::icon_dib(ICO, size).expect("an image");
            assert_eq!(width, size);
            let badged = badged_dib(image, Health::Failed).expect("a badge");
            // The same format and length: Windows reads it as before.
            assert_eq!(badged.len(), image.len());
            assert_eq!(badged[..DIB_HEADER], image[..DIB_HEADER]);
            assert_ne!(badged, image);
            let n = size as usize;
            // The dot is in the lower right corner: the first rows of the
            // file, which are the bottom rows of the image. BGRA.
            let up = (n as f32 * RADIUS).round() as usize;
            let (row, column) = (up - 1, n - up - (n as f32 * RADIUS * 0.6).round() as usize);
            let at = DIB_HEADER + (row * n + column) * 4;
            assert_eq!(&badged[at..at + 4], &[0x4d, 0x48, 0xe5, 0xff], "{size}");
            // The top left corner of the tile stays clear, and its mask
            // bit stays set: the last row of the mask is the top row.
            let top = DIB_HEADER + (n - 1) * n * 4;
            assert_eq!(badged[top + 3], 0);
            let mask_row = n.div_ceil(32) * 4;
            let mask = DIB_HEADER + n * n * 4 + (n - 1) * mask_row;
            assert_eq!(badged[mask] & 0x80, 0x80);
        }
        // A PNG, and a file that is no image.
        let (_, png) = crate::tray::icon_image(ICO, 256).expect("the largest");
        assert_eq!(badged_dib(png, Health::Failed), None);
        assert_eq!(badged_dib(b"short", Health::Failed), None);
    }
}
