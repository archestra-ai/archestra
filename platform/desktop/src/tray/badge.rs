//! The badge of the tray icon: a dot in the lower right corner of the logo
//! that shows the connection to Archestra ([`Health`]) before the menu
//! opens, and the signs of the lines of the menu ([`Sign`]).
//!
//! The dots of the web app's Connect page, in its colours: always one solid
//! dot, whose colour says the state. Emerald: connected. Translucent grey:
//! not connected. Amber: it needs the person, and, pulsing, a connection in
//! work (connecting or disconnecting). Red: it failed, or does not answer.
//! A clear ring keeps the dot apart from the logo under it, as the ring of
//! the card around the dot of a logo on that page. The words of the line,
//! and the tooltip, say the state too.
//!
//! A pulsing dot is drawn in two frames, full and faded ([`Badge::frame`]):
//! the tray icon shows one, then the other, on the beat of
//! [`super::pulse`].
//!
//! Plain pixels with no OS types, so that every system tests the drawing.
//! Windows takes the image of the `.ico` with the badge
//! ([`badged_dib`]), Linux the pixmaps of the item ([`badged_argb`]).

use super::model::{Health, Sign};

/// How the badge of a state looks: a solid dot.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Badge {
    /// Red, green, blue.
    pub colour: [u8; 3],
    /// How much of the dot covers what is under it, from 0 to 1.
    pub opacity: f32,
    /// A connection in work: the dot pulses ([`Badge::frame`]).
    pub pulse: bool,
}

impl Badge {
    const fn solid(colour: [u8; 3]) -> Self {
        Self {
            colour,
            opacity: 1.0,
            pulse: false,
        }
    }

    /// The badge in a frame of its pulse: a pulsing dot is faded in every
    /// other frame. Any other dot is the same in both.
    pub fn frame(self, faded: bool) -> Self {
        if self.pulse && faded {
            Self {
                opacity: self.opacity * PULSE_LOW,
                ..self
            }
        } else {
            self
        }
    }
}

/// How much of a pulsing dot shows in its faded frame.
const PULSE_LOW: f32 = 0.35;

// The colours of the dots of the web app (Tailwind v4): emerald-500,
// amber-500, red-500, and a grey that is the muted text at half of it.
const EMERALD: [u8; 3] = [0x00, 0xbc, 0x7d];
const AMBER: [u8; 3] = [0xfe, 0x9a, 0x00];
const RED: [u8; 3] = [0xfb, 0x2c, 0x36];
const GREY: [u8; 3] = [0x8e, 0x8e, 0x93];
/// The grey of "not connected" is translucent, as on the Connect page.
const GREY_OPACITY: f32 = 0.5;

const fn grey() -> Badge {
    Badge {
        colour: GREY,
        opacity: GREY_OPACITY,
        pulse: false,
    }
}

const fn working() -> Badge {
    Badge {
        colour: AMBER,
        opacity: 1.0,
        pulse: true,
    }
}

/// The badge of a state. Mid tones, which read on a light and on a dark
/// taskbar.
pub fn badge(health: Health) -> Badge {
    match health {
        Health::Connected => Badge::solid(EMERALD),
        Health::NotConnected => grey(),
        // A host that a run connects, or whose Archestra did not answer
        // yet: as the line of the host in the menu.
        Health::Connecting => working(),
        // Connected, and its Archestra does not answer.
        Health::Failed => Badge::solid(RED),
    }
}

/// The badge of the state of a line of the menu, in the colours of the
/// badge of the tray icon. `None`: [`Sign::Missing`], which is no badge
/// (the logo is faint).
pub fn sign_badge(sign: Sign) -> Option<Badge> {
    Some(match sign {
        Sign::On => Badge::solid(EMERALD),
        // Not connected; and a host that answers, which this computer is not
        // connected to: nothing failed, and not all of it is on.
        Sign::Off | Sign::Reached => grey(),
        Sign::Working => working(),
        Sign::Needs => Badge::solid(AMBER),
        Sign::Failed | Sign::ConnectFailed => Badge::solid(RED),
        Sign::Missing => return None,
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

/// The badge in the lower right corner of an icon of `size` pixels, flush
/// with its edges: the dot is a little over a third as wide as the icon,
/// 6 pixels at 16, 9 at 24, as the badges of other menu bar and tray
/// icons.
fn corner(size: usize) -> Place {
    let side = size as f32;
    let radius = side * RADIUS;
    Place {
        centre: side - radius,
        radius,
        clear: radius + (side * 0.05).max(1.0),
    }
}

/// Draws the badge of `health` on an image of `size` × `size` pixels:
/// RGBA with straight alpha, the top row first, in the faded frame of its
/// pulse or not. The logo is cleared in a ring around the dot, so that the
/// dot stands apart from the tile on any taskbar.
pub fn draw(rgba: &mut [u8], size: usize, health: Health, faded: bool) {
    paint(rgba, size, badge(health).frame(faded), corner(size));
}

/// Draws the badge of `sign` on the logo of a line of the menu, as
/// [`draw`] does on the tray icon. [`Sign::Missing`] has no badge: the
/// logo is made faint, as the line of a thing that is not there.
pub fn draw_sign(rgba: &mut [u8], size: usize, sign: Sign, faded: bool) {
    match sign_badge(sign) {
        Some(badge) => paint(rgba, size, badge.frame(faded), corner(size)),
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
/// with straight alpha, the top row first. The dot is in the middle, as the
/// bullet of a line, and as wide as the badge on a logo of that size: one
/// dot on every line of the menu.
/// [`Sign::Missing`] is a clear image.
pub fn sign_image(size: usize, sign: Sign, faded: bool) -> Vec<u8> {
    let mut rgba = vec![0; size * size * 4];
    if let Some(badge) = sign_badge(sign) {
        let side = size as f32;
        let place = Place {
            centre: side / 2.0,
            radius: side * ALONE,
            clear: 0.0,
        };
        paint(&mut rgba, size, badge.frame(faded), place);
    }
    rgba
}

/// The radius of a sign alone, as a part of the side of its icon: that of
/// the badge.
const ALONE: f32 = RADIUS;

fn paint(rgba: &mut [u8], size: usize, badge: Badge, place: Place) {
    if size == 0 || rgba.len() != size * size * 4 {
        return;
    }
    let Place {
        centre,
        radius,
        clear: ring,
    } = place;
    for y in 0..size {
        for x in 0..size {
            let (mut clear, mut dot) = (0.0_f32, 0.0_f32);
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
                }
            }
            let (clear, dot) = (clear / 16.0, dot / 16.0 * badge.opacity);
            if clear == 0.0 && dot == 0.0 {
                continue;
            }
            let pixel = &mut rgba[(y * size + x) * 4..(y * size + x) * 4 + 4];
            // The logo under the ring goes, then the dot comes over what is
            // left.
            let mut colour = [
                f32::from(pixel[0]),
                f32::from(pixel[1]),
                f32::from(pixel[2]),
            ];
            let mut alpha = f32::from(pixel[3]) / 255.0 * (1.0 - clear);
            let over = badge.colour.map(f32::from);
            let out = dot + alpha * (1.0 - dot);
            if out > 0.0 {
                for channel in 0..3 {
                    colour[channel] =
                        (over[channel] * dot + colour[channel] * alpha * (1.0 - dot)) / out;
                }
            }
            alpha = out;
            for channel in 0..3 {
                pixel[channel] = colour[channel].round().clamp(0.0, 255.0) as u8;
            }
            pixel[3] = (alpha * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

/// The radius of the dot, as a part of the side of the icon.
const RADIUS: f32 = 0.18;

/// The pixmap of a StatusNotifierItem (`size` × `size` pixels, ARGB in
/// network byte order) with the badge of `health`, in the faded frame of its
/// pulse or not.
#[cfg(any(target_os = "linux", test))]
pub fn badged_argb(argb: &[u8], size: usize, health: Health, faded: bool) -> Vec<u8> {
    let mut rgba: Vec<u8> = argb
        .chunks_exact(4)
        .flat_map(|pixel| [pixel[1], pixel[2], pixel[3], pixel[0]])
        .collect();
    draw(&mut rgba, size, health, faded);
    rgba.chunks_exact(4)
        .flat_map(|pixel| [pixel[3], pixel[0], pixel[1], pixel[2]])
        .collect()
}

/// The length of the header of an image in an `.ico` that is no PNG.
#[cfg(any(windows, test))]
const DIB_HEADER: usize = 40;

/// The pixels of an image of an `.ico` file (a 32-bit image of the
/// resource format: the header, the pixels as BGRA from the bottom row up,
/// then the mask) as RGBA from the top row down, with the width of the
/// image. `None`: not such an image (a PNG, or fewer colours).
#[cfg(any(windows, test))]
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
pub fn badged_dib(image: &[u8], health: Health, faded: bool) -> Option<Vec<u8>> {
    let (size, mut rgba) = dib_rgba(image)?;
    let pixels = rgba.len();
    let mask_row = size.div_ceil(32) * 4;
    draw(&mut rgba, size, health, faded);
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

    /// The pixel in the middle of the dot in the corner of a tile.
    fn middle_of_corner(image: &[u8], size: usize) -> [u8; 4] {
        let centre = size - (size as f32 * RADIUS).round() as usize;
        pixel(image, size, centre, centre)
    }

    /// The dots are those of the web app's Connect page, in its colours:
    /// emerald connected, amber in work (and needs the person), red failed,
    /// translucent grey not connected.
    #[test]
    fn the_dots_have_the_colours_of_the_web_app() {
        assert_eq!(badge(Health::Connected).colour, [0x00, 0xbc, 0x7d]);
        assert_eq!(badge(Health::Connecting).colour, [0xfe, 0x9a, 0x00]);
        assert_eq!(badge(Health::Failed).colour, [0xfb, 0x2c, 0x36]);
        assert_eq!(badge(Health::NotConnected).opacity, GREY_OPACITY);
        assert_eq!(
            sign_badge(Sign::Needs).map(|badge| badge.colour),
            Some(AMBER)
        );
        // One dot for each state of a line, as on the web app.
        assert_eq!(sign_badge(Sign::Reached), sign_badge(Sign::Off));
        assert_eq!(sign_badge(Sign::ConnectFailed), sign_badge(Sign::Failed));
        assert_eq!(sign_badge(Sign::Missing), None);
    }

    /// Each state of the icon has a solid dot in the lower right corner,
    /// with a clear ring between it and the logo, and only the tile
    /// elsewhere.
    #[test]
    fn each_state_has_a_dot_of_its_colour_in_the_lower_right_corner() {
        for size in [16, 20, 22, 24, 32, 40, 48, 64] {
            for health in ALL {
                let mut image = tile(size);
                draw(&mut image, size, health, false);
                let badge = badge(health);
                let [r, g, b, a] = middle_of_corner(&image, size);
                let expected = (badge.opacity * 255.0).round() as u8;
                if badge.opacity == 1.0 {
                    assert_eq!(([r, g, b], a), (badge.colour, 255), "{size} {health:?}");
                } else {
                    // Translucent: the cleared ring is under it, so its own
                    // alpha shows.
                    assert_eq!(
                        ([r, g, b], a),
                        (badge.colour, expected),
                        "{size} {health:?}"
                    );
                }
                assert_eq!(pixel(&image, size, 0, 0), [0x11, 0x11, 0x11, 0xff]);
                // A clear ring keeps the dot apart from the tile.
                let centre = size - (size as f32 * RADIUS).round() as usize;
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

    /// The states differ by colour alone: the same dot.
    #[test]
    fn the_states_differ_by_colour() {
        let drawn = |health| {
            let mut image = tile(24);
            draw(&mut image, 24, health, false);
            image
        };
        let images = ALL.map(drawn);
        for (index, image) in images.iter().enumerate() {
            assert!(images[index + 1..].iter().all(|other| other != image));
        }
        // The icon and the line of its host: the same dot.
        for (health, sign) in [
            (Health::Connected, Sign::On),
            (Health::NotConnected, Sign::Off),
            (Health::Connecting, Sign::Working),
            (Health::Failed, Sign::Failed),
        ] {
            assert_eq!(Some(badge(health)), sign_badge(sign), "{health:?}");
        }
    }

    /// A connection in work pulses, as the dot of a computer that connects
    /// on the Connect page: its faded frame shows less of it. No other dot
    /// pulses.
    #[test]
    fn a_connection_in_work_pulses_and_nothing_else_does() {
        for health in ALL {
            let frames = [false, true].map(|faded| {
                let mut image = tile(24);
                draw(&mut image, 24, health, faded);
                image
            });
            assert_eq!(
                frames[0] != frames[1],
                health == Health::Connecting,
                "{health:?}"
            );
        }
        let full = sign_image(24, Sign::Working, false);
        let faded = sign_image(24, Sign::Working, true);
        assert!(pixel(&faded, 24, 12, 12)[3] < pixel(&full, 24, 12, 12)[3]);
        assert_eq!(
            sign_image(24, Sign::Needs, true),
            sign_image(24, Sign::Needs, false)
        );
    }

    /// The sign of a line with no logo: a solid dot of its colour in the
    /// middle of a clear image.
    #[test]
    fn a_sign_alone_is_a_dot_in_the_middle_of_a_clear_image() {
        for size in [16, 20, 24, 28, 32, 36, 40, 48] {
            for sign in [
                Sign::On,
                Sign::Off,
                Sign::Working,
                Sign::Needs,
                Sign::Failed,
            ] {
                let image = sign_image(size, sign, false);
                let badge = sign_badge(sign).expect("a badge");
                assert_eq!(image.len(), size * size * 4);
                assert_eq!(pixel(&image, size, 0, 0)[3], 0, "{size} {sign:?}");
                let [r, g, b, a] = pixel(&image, size, size / 2, size / 2);
                assert_eq!([r, g, b], badge.colour, "{size} {sign:?}");
                assert_eq!(a, (badge.opacity * 255.0).round() as u8, "{size} {sign:?}");
            }
        }
        assert!(
            sign_image(16, Sign::Missing, false)
                .iter()
                .all(|byte| *byte == 0)
        );
    }

    /// The sign on a logo is the badge of the tray icon; a logo of a thing
    /// that is not there is faint, with no badge.
    #[test]
    fn a_sign_on_a_logo_is_a_badge_in_its_corner() {
        for size in [16, 24, 32, 48] {
            let mut on = tile(size);
            draw_sign(&mut on, size, Sign::On, false);
            let mut connected = tile(size);
            draw(&mut connected, size, Health::Connected, false);
            assert_eq!(on, connected, "{size}");
            let mut missing = tile(size);
            draw_sign(&mut missing, size, Sign::Missing, false);
            assert!(missing.chunks_exact(4).all(|pixel| pixel[3] == FAINT as u8));
        }
    }

    /// The dot of a line with no logo, as of a host, is as wide as the
    /// badge on a logo: one size of dot on every line of the menu.
    #[test]
    fn a_sign_alone_is_as_wide_as_a_badge() {
        // The area of the dot, in pixels: the dots fall on the pixels
        // apart, in the middle and in the corner.
        let area = |image: &[u8]| {
            image
                .chunks_exact(4)
                .map(|pixel| f32::from(pixel[3]) / 255.0)
                .sum::<f32>()
        };
        for size in [16, 24, 32, 48] {
            let mut clear = vec![0; size * size * 4];
            draw_sign(&mut clear, size, Sign::On, false);
            let alone = area(&sign_image(size, Sign::On, false));
            assert!((alone - area(&clear)).abs() < 0.5, "{size}");
            // Under half the side wide.
            let side = size as f32;
            assert!(
                alone < std::f32::consts::PI * (side / 4.0).powi(2),
                "{size}"
            );
        }
    }

    #[test]
    fn an_image_of_the_wrong_length_is_left_alone() {
        let mut image = vec![7; 10];
        draw(&mut image, 16, Health::Failed, false);
        assert_eq!(image, vec![7; 10]);
        draw(&mut [], 0, Health::Failed, false);
    }

    #[test]
    fn the_pixmap_of_linux_keeps_its_byte_order() {
        // One opaque dark pixel as A, R, G, B.
        let argb = [0xff, 0x11, 0x22, 0x33].repeat(24 * 24);
        let badged = badged_argb(&argb, 24, Health::Connected, false);
        assert_eq!(badged.len(), argb.len());
        assert_eq!(&badged[..4], &[0xff, 0x11, 0x22, 0x33]);
        let last = &badged[(19 * 24 + 19) * 4..(19 * 24 + 19) * 4 + 4];
        assert_eq!(last, &[0xff, 0x00, 0xbc, 0x7d]);
    }

    #[test]
    fn the_images_of_the_icon_file_take_the_badge() {
        const ICO: &[u8] = include_bytes!("../../assets/archestra.ico");
        for size in [16_u32, 20, 24, 32, 48] {
            let (width, image) = crate::tray::icon_dib(ICO, size).expect("an image");
            assert_eq!(width, size);
            let badged = badged_dib(image, Health::Failed, false).expect("a badge");
            // The same format and length: Windows reads it as before.
            assert_eq!(badged.len(), image.len());
            assert_eq!(badged[..DIB_HEADER], image[..DIB_HEADER]);
            assert_ne!(badged, image);
            let n = size as usize;
            // The dot is in the lower right corner: the first rows of the
            // file, which are the bottom rows of the image. BGRA, in full.
            let side = (n as f32 * RADIUS * 2.0).round() as usize;
            let drawn = (0..side).any(|row| {
                (n - side..n).any(|column| {
                    let at = DIB_HEADER + (row * n + column) * 4;
                    badged[at..at + 4] == [0x36, 0x2c, 0xfb, 0xff]
                })
            });
            assert!(drawn, "{size}");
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
        assert_eq!(badged_dib(png, Health::Failed, false), None);
        assert_eq!(badged_dib(b"short", Health::Failed, false), None);
    }
}
