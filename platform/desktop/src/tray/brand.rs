//! The brand of the current deployment in the tray icon: the name of its
//! product and its icon.
//!
//! The manifest of a deployment names the icon by the SHA-256 of its file
//! (and of a second one for dark surfaces). The check of the tray icon
//! ([`super::snapshot::check`]) fetches a file whose SHA-256 is not the one
//! of the stored file, and stores it in the folder of the context as
//! `icon.ico` (`icon-dark.ico`), in one rename. A manifest that names no
//! icon deletes the stored files; a fetch that fails keeps them.
//!
//! The tray icon, its windows and its notifications show the stored icon of
//! the current context, else the one that the program brings. The icon of
//! the program file itself never changes: one signed file serves every
//! deployment.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::SystemTime;

use super::actions::product_of;
use super::model::PRODUCT;
use super::{ICON, badge, ico_images, is_png};
use crate::connect::manifest::ManifestIcon;
use crate::connect::remote::Remote;
use crate::contexts::{self, Context};
use crate::program::sha256_hex;

/// The largest icon file that is taken, in bytes.
pub const MAX_ICON_LEN: usize = 1024 * 1024;

const ICON_FILE: &str = "icon.ico";
const DARK_ICON_FILE: &str = "icon-dark.ico";

/// Where the icon of a context is stored: the one for dark surfaces, or
/// the one for every other.
pub fn icon_path(home: &Path, context: &Context, dark: bool) -> PathBuf {
    context
        .folder(home)
        .join(if dark { DARK_ICON_FILE } else { ICON_FILE })
}

/// The file is an icon that every place of the tray icon can show: it has
/// an image of each width and encoding that the icon of the program has,
/// and each image that is no PNG is one that the badge can be drawn on.
pub fn usable(ico: &[u8]) -> bool {
    let shape = |(width, image): &(u32, &[u8])| (*width, is_png(image));
    let Some(images) = ico_images(ico) else {
        return false;
    };
    let needed = ico_images(ICON).unwrap_or_default();
    needed
        .iter()
        .all(|needed| images.iter().any(|image| shape(image) == shape(needed)))
        && images
            .iter()
            .all(|(_, image)| is_png(image) || badge::dib_rgba(image).is_some())
}

/// What the tray icon shows of the current deployment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Brand {
    /// The name of the product: what the desktop app is called.
    pub name: String,
    /// The stored icon of the current context, and where it is.
    pub icon: Option<(PathBuf, Arc<Vec<u8>>)>,
    /// The one for dark surfaces.
    pub dark_icon: Option<(PathBuf, Arc<Vec<u8>>)>,
}

impl Brand {
    /// The brand of the current context of `home`. A stored file that is no
    /// usable icon counts as none.
    pub fn read(home: &Path) -> Self {
        let current = contexts::load(home)
            .ready()
            .ok()
            .and_then(|contexts| contexts.current().cloned());
        let Some(context) = current else {
            return Self {
                name: PRODUCT.to_owned(),
                icon: None,
                dark_icon: None,
            };
        };
        let stored = |dark: bool| {
            let path = icon_path(home, &context, dark);
            let bytes = read_icon(&path)?;
            Some((path, Arc::new(bytes)))
        };
        Self {
            name: product_of(&context),
            icon: stored(false),
            dark_icon: stored(true),
        }
    }

    /// The icon file for a surface that is dark or not: the stored one for
    /// dark surfaces where there is one, else the stored one, else the one
    /// of the program.
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub fn ico(&self, dark: bool) -> Arc<Vec<u8>> {
        let stored = if dark {
            self.dark_icon.as_ref().or(self.icon.as_ref())
        } else {
            self.icon.as_ref()
        };
        stored.map_or_else(built_in, |(_, bytes)| Arc::clone(bytes))
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn built_in() -> Arc<Vec<u8>> {
    static BUILT_IN: OnceLock<Arc<Vec<u8>>> = OnceLock::new();
    Arc::clone(BUILT_IN.get_or_init(|| Arc::new(ICON.to_vec())))
}

/// A stored icon. `None`: no file, one that is too large, or no usable
/// icon.
fn read_icon(path: &Path) -> Option<Vec<u8>> {
    let length = std::fs::metadata(path).ok()?.len();
    if length > MAX_ICON_LEN as u64 {
        return None;
    }
    std::fs::read(path).ok().filter(|bytes| usable(bytes))
}

/// What the brand is read from: when one of these changes, it is read
/// again.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Stamp {
    context: Option<String>,
    name: String,
    files: [Option<(u64, Option<SystemTime>)>; 2],
}

impl Stamp {
    fn of(home: &Path) -> Self {
        let current = contexts::load(home)
            .ready()
            .ok()
            .and_then(|contexts| contexts.current().cloned());
        let file = |dark: bool| {
            let meta = std::fs::metadata(icon_path(home, current.as_ref()?, dark)).ok()?;
            Some((meta.len(), meta.modified().ok()))
        };
        Self {
            files: [file(false), file(true)],
            name: current
                .as_ref()
                .map_or_else(|| PRODUCT.to_owned(), product_of),
            context: current.map(|context| context.id),
        }
    }
}

/// The brand that the windows of this process show, with a number that
/// goes up at each change.
struct Shown {
    stamp: Option<Stamp>,
    revision: u64,
    brand: Brand,
}

fn shown() -> std::sync::MutexGuard<'static, Shown> {
    static SHOWN: OnceLock<Mutex<Shown>> = OnceLock::new();
    SHOWN
        .get_or_init(|| {
            Mutex::new(Shown {
                stamp: None,
                revision: 0,
                brand: Brand {
                    name: PRODUCT.to_owned(),
                    icon: None,
                    dark_icon: None,
                },
            })
        })
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Brings the brand of this process up to date with the current context of
/// `home`: its name and its stored icons. It reads the files again only
/// when the context, its name or a file changed. Gives a number that is
/// another one after each change.
#[cfg_attr(
    not(any(windows, target_os = "linux", target_os = "macos")),
    allow(dead_code)
)]
pub fn follow(home: &Path) -> u64 {
    let stamp = Stamp::of(home);
    let mut shown = shown();
    if shown.stamp.as_ref() != Some(&stamp) {
        shown.brand = Brand::read(home);
        shown.stamp = Some(stamp);
        shown.revision += 1;
    }
    shown.revision
}

/// The brand that [`follow`] read last: the one of the program before the
/// first.
#[cfg_attr(
    not(any(windows, target_os = "linux", target_os = "macos")),
    allow(dead_code)
)]
pub fn current() -> Brand {
    shown().brand.clone()
}

/// Why an icon was not taken.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum IconError {
    #[error("the deployment did not send it: {0}")]
    NotSent(String),
    #[error("it has more than {MAX_ICON_LEN} bytes")]
    TooLarge,
    #[error("its SHA-256 is not the one that the deployment names")]
    OtherFile,
    #[error("it is no icon file with the images that the tray icon shows")]
    NotUsable,
    #[error("it could not be stored: {0}")]
    NotStored(String),
}

/// The bytes of a fetched icon, when they are the file that the manifest
/// names and an icon that can be shown.
pub fn checked(bytes: Vec<u8>, sha256: &str) -> Result<Vec<u8>, IconError> {
    if bytes.len() > MAX_ICON_LEN {
        return Err(IconError::TooLarge);
    }
    if !sha256_hex(&bytes).eq_ignore_ascii_case(sha256) {
        return Err(IconError::OtherFile);
    }
    if !usable(&bytes) {
        return Err(IconError::NotUsable);
    }
    Ok(bytes)
}

/// Asks the deployment for its icon. It stops at the first byte past the
/// largest size.
async fn fetch(remote: &Remote, dark: bool) -> Result<Vec<u8>, IconError> {
    let not_sent = |error: reqwest::Error| IconError::NotSent(error.to_string());
    let theme = if dark { "?theme=dark" } else { "" };
    let url = format!("{}/api/archestra-cli/icon{theme}", remote.base_url());
    let mut response = remote.http().get(url).send().await.map_err(not_sent)?;
    if !response.status().is_success() {
        return Err(IconError::NotSent(format!(
            "it answered {}",
            response.status().as_u16()
        )));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_ICON_LEN as u64)
    {
        return Err(IconError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(not_sent)? {
        if bytes.len() + chunk.len() > MAX_ICON_LEN {
            return Err(IconError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Follows what the manifest of the deployment of `context` says of its
/// icon: fetches and stores a file that is not the stored one, deletes the
/// stored files that the manifest does not name. A file that could not be
/// fetched, or that is refused, leaves what is stored. `true`: a stored
/// file changed.
pub async fn follow_manifest(
    home: &Path,
    context: &Context,
    remote: &Remote,
    icon: Option<&ManifestIcon>,
) -> bool {
    let named = [
        (false, icon.map(|icon| icon.sha256.as_str())),
        (true, icon.and_then(|icon| icon.dark_sha256.as_deref())),
    ];
    let mut changed = false;
    for (dark, sha256) in named {
        let path = icon_path(home, context, dark);
        let Some(sha256) = sha256 else {
            changed |= std::fs::remove_file(&path).is_ok();
            continue;
        };
        let stored = std::fs::read(&path).ok().map(|bytes| sha256_hex(&bytes));
        if stored.is_some_and(|stored| stored.eq_ignore_ascii_case(sha256)) {
            continue;
        }
        let taken = match fetch(remote, dark).await {
            Ok(bytes) => checked(bytes, sha256).and_then(|bytes| {
                store(&path, &bytes).map_err(|error| IconError::NotStored(error.to_string()))
            }),
            Err(error) => Err(error),
        };
        match taken {
            Ok(()) => changed = true,
            Err(error) => {
                tracing::warn!(%error, dark, "the icon of the deployment stays as it is");
            }
        }
    }
    changed
}

/// Writes an icon in one rename.
fn store(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    crate::bridge::files::replace_file(path, |temporary| std::fs::write(temporary, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A brand icon: the icon of the program with every pixel of its
    /// images that are no PNG made red.
    pub(crate) fn brand_icon() -> Vec<u8> {
        // One slice for both: each use of a `const` may be its own copy.
        let icon: &[u8] = ICON;
        let mut ico = icon.to_vec();
        let places: Vec<(usize, usize)> = ico_images(icon)
            .expect("the icon of the program")
            .iter()
            .filter(|(_, image)| !is_png(image))
            .map(|(width, image)| {
                let offset = image.as_ptr() as usize - icon.as_ptr() as usize;
                (offset + 40, (*width * *width) as usize)
            })
            .collect();
        for (from, pixels) in places {
            for pixel in ico[from..from + pixels * 4].chunks_exact_mut(4) {
                pixel.copy_from_slice(&[0x00, 0x00, 0xff, 0xff]);
            }
        }
        ico
    }

    fn with_a_context(home: &Path, app_name: Option<&str>) -> Context {
        let mut all = contexts::Contexts::empty();
        let id = all.add("https://acme.example.com", None);
        all.by_id_mut(&id).expect("the context").app_name = app_name.map(str::to_owned);
        all.current = Some(id.clone());
        contexts::save(home, &all).expect("save");
        all.by_id_mut(&id).expect("the context").clone()
    }

    #[test]
    fn only_an_icon_with_the_images_of_the_program_is_usable() {
        assert!(usable(ICON));
        assert!(usable(&brand_icon()));
        assert!(!usable(b"not an icon"));
        assert!(!usable(&[]));
        // A file with one image fewer: its count says so.
        let mut fewer = ICON.to_vec();
        let count = u16::from_le_bytes([fewer[4], fewer[5]]) - 1;
        fewer[4..6].copy_from_slice(&count.to_le_bytes());
        assert!(!usable(&fewer));
        // An image that is no PNG and no 32-bit image.
        let mut other = ICON.to_vec();
        let first =
            ico_images(ICON).expect("images")[0].1.as_ptr() as usize - ICON.as_ptr() as usize;
        other[first + 14] = 24;
        assert!(!usable(&other));
        // Cut off: the last image is not in the file.
        assert!(!usable(&ICON[..ICON.len() - 1]));
    }

    #[test]
    fn a_fetched_icon_is_the_file_that_the_manifest_names() {
        let icon = brand_icon();
        let sha256 = sha256_hex(&icon);
        assert_eq!(checked(icon.clone(), &sha256), Ok(icon.clone()));
        assert_eq!(
            checked(icon.clone(), &sha256.to_uppercase()),
            Ok(icon.clone())
        );
        assert_eq!(
            checked(icon.clone(), &sha256_hex(b"another")),
            Err(IconError::OtherFile)
        );
        let text = b"not an icon".to_vec();
        assert_eq!(
            checked(text.clone(), &sha256_hex(&text)),
            Err(IconError::NotUsable)
        );
        let large = vec![0; MAX_ICON_LEN + 1];
        assert_eq!(
            checked(large.clone(), &sha256_hex(&large)),
            Err(IconError::TooLarge)
        );
    }

    #[test]
    fn the_brand_is_the_name_and_the_stored_icon_of_the_current_context() {
        let home = tempfile::tempdir().expect("home");
        // No context: the name and the icon of the program.
        let none = Brand::read(home.path());
        assert_eq!(none.name, "Archestra");
        assert_eq!(*none.ico(false), ICON);
        assert_eq!(*none.ico(true), ICON);

        let context = with_a_context(home.path(), Some("Acme AI"));
        let named = Brand::read(home.path());
        assert_eq!(named.name, "Acme AI");
        assert_eq!((named.icon.clone(), named.dark_icon.clone()), (None, None));

        // A stored icon is shown on every surface; one for dark surfaces
        // only there.
        let icon = brand_icon();
        let path = icon_path(home.path(), &context, false);
        assert!(path.ends_with(format!("contexts/{}/icon.ico", context.id)));
        store(&path, &icon).expect("store");
        let light = Brand::read(home.path());
        assert_eq!(
            light.icon.as_ref().map(|(path, _)| path.clone()),
            Some(path)
        );
        assert_eq!(*light.ico(false), icon);
        assert_eq!(*light.ico(true), icon);
        let dark_path = icon_path(home.path(), &context, true);
        assert!(dark_path.ends_with("icon-dark.ico"));
        store(&dark_path, ICON).expect("store");
        let both = Brand::read(home.path());
        assert_eq!(*both.ico(false), icon);
        assert_eq!(*both.ico(true), ICON);

        // A stored file that is no icon counts as none.
        store(&icon_path(home.path(), &context, false), b"broken").expect("store");
        let broken = Brand::read(home.path());
        assert_eq!(broken.icon, None);
        assert_eq!(*broken.ico(false), ICON);
    }

    #[test]
    fn the_stamp_changes_with_the_context_its_name_and_its_files() {
        let home = tempfile::tempdir().expect("home");
        let none = Stamp::of(home.path());
        assert_eq!(none.context, None);
        let context = with_a_context(home.path(), None);
        let added = Stamp::of(home.path());
        assert_ne!(added, none);
        assert_eq!(added.name, "Archestra");
        with_a_context(home.path(), Some("Acme AI"));
        let named = Stamp::of(home.path());
        assert_eq!(named.name, "Acme AI");
        // The ids are made anew by `with_a_context`: take the one of now.
        let context = contexts::load(home.path())
            .ready()
            .expect("contexts")
            .current()
            .cloned()
            .unwrap_or(context);
        store(&icon_path(home.path(), &context, false), &brand_icon()).expect("store");
        let with_icon = Stamp::of(home.path());
        assert_ne!(with_icon, named);
        assert_eq!(with_icon, Stamp::of(home.path()), "nothing changed");
        std::fs::remove_file(icon_path(home.path(), &context, false)).expect("remove");
        assert_eq!(Stamp::of(home.path()).files, [None, None]);
    }
}
