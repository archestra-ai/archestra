//! The badge of the tray icon: a dot in the lower right corner of the logo
//! that shows the connection to Archestra ([`Health`]) before the menu
//! opens. Green: connected. Grey: no connection yet. Red with a white
//! mark: the Archestra of the context does not answer.
//!
//! Plain pixels with no OS types, so that every system tests the drawing.
//! Windows takes the image of the `.ico` with the badge
//! ([`badged_dib`]), Linux the pixmaps of the item ([`badged_argb`]).

use super::model::Health;

/// How the badge of a state looks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Badge {
    /// Red, green, blue.
    pub colour: [u8; 3],
    /// A white exclamation mark in it: the state is not told by the colour
    /// alone.
    pub mark: bool,
}

/// The badge of a state. Mid tones, which read on a light and on a dark
/// taskbar.
pub fn badge(health: Health) -> Badge {
    match health {
        Health::Connected => Badge {
            colour: [0x2d, 0xb5, 0x4e],
            mark: false,
        },
        Health::NotConnected | Health::Connecting => Badge {
            colour: [0x8e, 0x8e, 0x93],
            mark: false,
        },
        Health::Failed => Badge {
            colour: [0xe5, 0x48, 0x4d],
            mark: true,
        },
    }
}

/// Draws the badge of `health` on an image of `size` × `size` pixels:
/// RGBA with straight alpha, the top row first. The logo is cleared in a
/// ring around the dot, so that the dot stands apart from the tile on any
/// taskbar.
pub fn draw(rgba: &mut [u8], size: usize, health: Health) {
    if size == 0 || rgba.len() != size * size * 4 {
        return;
    }
    let badge = badge(health);
    let side = size as f32;
    // The dot is a little less than half as wide as the icon, in its
    // corner: 7 pixels at 16, 11 at 24. Larger, it hides the mark of the
    // logo.
    let radius = side * RADIUS;
    let centre = side - radius;
    let ring = radius + (side * 0.07).max(1.0);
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
                if distance <= radius {
                    dot += 1.0;
                    if badge.mark && in_mark(at_x / radius, at_y / radius) {
                        mark += 1.0;
                    }
                }
            }
            let (clear, dot, mark) = (clear / 16.0, dot / 16.0, mark / 16.0);
            if clear == 0.0 {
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
