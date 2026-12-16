//! The parts of the tray icon on Linux that need no session bus, so that
//! every system tests them:
//!
//! - the menu as a `com.canonical.dbusmenu` tree ([`layout`]): the desktop
//!   draws it, in its own theme, with the logo of each app as a PNG file
//!   ([`menu_icon`]);
//! - the icon as the pixmaps of a StatusNotifierItem ([`pixmaps`]);
//! - the dialogs of the desktop's own helper, `zenity` or `kdialog`
//!   ([`Helper`]);
//! - the start at login, an XDG autostart entry ([`autostart_entry`]);
//! - the terminals that a link opens where nothing else can ask
//!   ([`TERMINALS`]).
//!
//! `linux` puts them on the session bus.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};

use super::app_icons;
use super::model::{Action, Entry, Icon, Mark};
use super::status::View;
use crate::links::register::exec_word;

/// The id of the root of the menu.
pub const ROOT: i32 = 0;

/// The mark of an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toggle {
    /// A check mark, on or off.
    Check(bool),
}

/// One item of the menu, with its children.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    pub id: i32,
    pub separator: bool,
    /// The text, with `_` doubled: one `_` marks an access key there.
    pub label: String,
    pub enabled: bool,
    /// The picture before the label: a logo, a sign, or both.
    pub icon: Option<Icon>,
    pub toggle: Option<Toggle>,
    /// It opens the children.
    pub submenu: bool,
    /// What a click does. `None`: nothing.
    pub action: Option<Action>,
    pub children: Vec<Node>,
}

/// The value of a property of an item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Property {
    Text(String),
    Flag(bool),
    Number(i32),
    /// The bytes of a file: the PNG of a logo.
    Bytes(&'static [u8]),
}

impl Node {
    fn new(id: i32) -> Self {
        Self {
            id,
            separator: false,
            label: String::new(),
            enabled: true,
            icon: None,
            toggle: None,
            submenu: false,
            action: None,
            children: Vec::new(),
        }
    }

    /// The properties of the item that differ from their defaults in the
    /// specification of `com.canonical.dbusmenu`.
    pub fn properties(&self) -> Vec<(&'static str, Property)> {
        let mut properties = Vec::new();
        if self.id == ROOT {
            properties.push(("children-display", Property::Text("submenu".to_owned())));
            return properties;
        }
        if self.separator {
            properties.push(("type", Property::Text("separator".to_owned())));
            return properties;
        }
        properties.push(("label", Property::Text(self.label.clone())));
        if !self.enabled {
            properties.push(("enabled", Property::Flag(false)));
        }
        if let Some(png) = self.icon.and_then(menu_icon) {
            properties.push(("icon-data", Property::Bytes(png)));
        }
        match self.toggle {
            Some(Toggle::Check(on)) => {
                properties.push(("toggle-type", Property::Text("checkmark".to_owned())));
                properties.push(("toggle-state", Property::Number(i32::from(on))));
            }
            None => {}
        }
        if self.submenu {
            properties.push(("children-display", Property::Text("submenu".to_owned())));
        }
        properties
    }

    /// The item with this id, in this tree.
    pub fn find(&self, id: i32) -> Option<&Self> {
        if self.id == id {
            return Some(self);
        }
        self.children.iter().find_map(|child| child.find(id))
    }
}

/// What changed from one tree of the menu to the next, as the desktop
/// hears of it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changes {
    /// The items of both trees whose properties changed: the new ones
    /// (`ItemsPropertiesUpdated`). GNOME's AppIndicator extension reads
    /// only the type of an item it knows already from a new layout.
    pub changed: Vec<(i32, Vec<(&'static str, Property)>)>,
    /// The properties that such items lost: back to their defaults.
    pub lost: Vec<(i32, Vec<&'static str>)>,
    /// The items of both trees whose children changed (`LayoutUpdated`
    /// for each): KDE Plasma reads again only the submenu named.
    pub parents: Vec<i32>,
}

pub fn changes(old: &Node, new: &Node) -> Changes {
    fn walk(old: &Node, node: &Node, changes: &mut Changes) {
        if let Some(before) = old.find(node.id) {
            let was = before.properties();
            let now = node.properties();
            let new: Vec<_> = now
                .iter()
                .filter(|property| !was.contains(property))
                .cloned()
                .collect();
            let gone: Vec<_> = was
                .iter()
                .filter(|(name, _)| !now.iter().any(|(other, _)| other == name))
                .map(|(name, _)| *name)
                .collect();
            if !new.is_empty() {
                changes.changed.push((node.id, new));
            }
            if !gone.is_empty() {
                changes.lost.push((node.id, gone));
            }
            let ids = |node: &Node| {
                node.children
                    .iter()
                    .map(|child| child.id)
                    .collect::<Vec<_>>()
            };
            if ids(before) != ids(node) {
                changes.parents.push(node.id);
            }
        }
        for child in &node.children {
            walk(old, child, changes);
        }
    }
    let mut changes = Changes::default();
    walk(old, new, &mut changes);
    changes
}

/// The submenus that a reading of `node` to `depth` levels leaves out: their
/// items are not in it.
pub fn unread_submenus(node: &Node, depth: i32) -> Vec<i32> {
    fn walk(node: &Node, depth: i32, unread: &mut Vec<i32>) {
        for child in &node.children {
            if !child.submenu {
                continue;
            }
            if depth <= 1 {
                unread.push(child.id);
            } else {
                walk(child, depth - 1, unread);
            }
        }
    }
    let mut unread = Vec::new();
    if depth >= 1 {
        walk(node, depth, &mut unread);
    }
    unread
}

/// The ids of the items. An item keeps its id while the tray icon runs, so
/// that a click on a menu that was drawn before a change still reaches it,
/// or nothing: never another item.
#[derive(Debug, Default)]
pub struct Ids {
    last: i32,
    by_key: HashMap<String, i32>,
}

impl Ids {
    fn of(&mut self, key: String) -> i32 {
        if let Some(id) = self.by_key.get(&key) {
            return *id;
        }
        self.last += 1;
        self.by_key.insert(key, self.last);
        self.last
    }
}

/// The menu of `entries` as a tree whose root has the id [`ROOT`].
pub fn layout(entries: &[Entry], ids: &mut Ids) -> Node {
    let mut root = Node::new(ROOT);
    root.submenu = true;
    root.children = children(entries, "", ids);
    root
}

fn children(entries: &[Entry], parent: &str, ids: &mut Ids) -> Vec<Node> {
    let mut used: HashMap<String, usize> = HashMap::new();
    let mut key = |key: String| {
        let count = used.entry(key.clone()).or_default();
        *count += 1;
        if *count == 1 {
            key
        } else {
            format!("{key}#{count}")
        }
    };
    entries
        .iter()
        .enumerate()
        .map(|(position, entry)| match entry {
            Entry::Note(text) => {
                // By place: its text changes with the state.
                let mut node = Node::new(ids.of(key(format!("{parent}/note{position}"))));
                node.label = label_text(text);
                node.enabled = false;
                node
            }
            Entry::Separator => {
                let mut node = Node::new(ids.of(key(format!("{parent}/separator{position}"))));
                node.separator = true;
                node
            }
            Entry::Item {
                label,
                action,
                mark,
                icon,
            } => {
                // A host keeps its id when it connects or disconnects, and
                // during a run, when it has no action: it is named by the
                // name that its line shows, which stays when its state
                // changes ("prod · Connected", "Can't reach prod").
                let host = match action {
                    None
                    | Some(
                        Action::UseContext { .. }
                        | Action::ConnectContext { .. }
                        | Action::DisconnectContext { .. },
                    ) => {
                        let named = label
                            .split_once(" · ")
                            .map_or(label.as_str(), |(name, _)| name);
                        Some(named.strip_prefix("Can't reach ").unwrap_or(named))
                    }
                    Some(_) => None,
                };
                let name = match (host, action) {
                    (Some(named), _) => format!("{parent}/host {named}"),
                    (None, Some(action)) => format!("{parent}/{}", action_key(action)),
                    (None, None) => unreachable!("a line with no action is a host"),
                };
                let mut node = Node::new(ids.of(key(name)));
                node.label = label_text(label);
                node.action = action.clone();
                node.toggle = match mark {
                    Mark::Check(on) => Some(Toggle::Check(*on)),
                    Mark::None => None,
                };
                node.icon = *icon;
                // A line with no action (a host during a run) is greyed.
                node.enabled = action.is_some();
                node
            }
            Entry::Submenu {
                label,
                detail,
                icon,
                entries,
            } => {
                // By place when its label says a state: the line of the
                // connection keeps its id when the state changes. A label
                // with a state after its name ("Clients · 1 connected")
                // keeps its id by the name.
                let named = label
                    .split_once(" · ")
                    .map_or(label.as_str(), |(name, _)| name);
                let name = match detail {
                    None if position == 0 => key(format!("{parent}/menu first")),
                    _ => key(format!("{parent}/menu {named}")),
                };
                let mut node = Node::new(ids.of(name.clone()));
                node.label = label_text(&submenu_label(label, detail.as_deref()));
                node.icon = *icon;
                node.submenu = true;
                node.children = children(entries, &name, ids);
                node
            }
            Entry::Stated { label, sign } => {
                // By its label: its sign changes with the state.
                let mut node = Node::new(ids.of(key(format!("{parent}/stated {label}"))));
                node.label = label_text(label);
                node.icon = Some(Icon::sign(*sign));
                // Not disabled: a desktop draws the picture of a disabled
                // line in grey, and the sign is its colour. The line has
                // no action, so a click does nothing.
                node
            }
        })
        .collect()
}

/// What names an item with an action among the ids: the action, but for a
/// switch, which keeps its id when it is turned on or off.
fn action_key(action: &Action) -> String {
    match action {
        Action::AtLogin { .. } => "AtLogin".to_owned(),
        action => format!("{action:?}"),
    }
}

/// The line of a submenu with its detail: after a tab, which the menus of
/// Qt put at the right edge as Windows does.
fn submenu_label(label: &str, detail: Option<&str>) -> String {
    match detail {
        Some(detail) => format!("{label}\t{detail}"),
        None => label.to_owned(),
    }
}

/// A text for a label of the menu: `_` marks an access key there, `__` is
/// the character.
pub fn label_text(text: &str) -> String {
    text.replace('_', "__")
}

/// The size of the logo of an app in the menu, in pixels. The menus of
/// Plasma and of GNOME draw an icon at 16 pixels on a screen at 100% and at
/// 32 on one at 200%, and scale the image they are given to that. 32 is
/// exact at 200% and one half at 100%, which stays sharp; an image of 16,
/// 22 or 24 pixels is blurred on one of the two.
pub const MENU_ICON_SIZE: u32 = 32;

/// Whether the menu of the desktop that `XDG_CURRENT_DESKTOP` names shows
/// the logos. The AppIndicator extension of GNOME draws no image on a line
/// that opens a submenu, and the line of each client opens one. So a menu
/// on GNOME has none.
pub fn shows_logos(current_desktop: Option<&str>) -> bool {
    !current_desktop.is_some_and(|desktops| {
        desktops
            .split(':')
            .any(|desktop| desktop.eq_ignore_ascii_case("GNOME"))
    })
}

/// The same menu with no logo on any line.
pub fn without_logos(mut node: Node) -> Node {
    node.icon = None;
    node.children = node.children.into_iter().map(without_logos).collect();
    node
}

/// The picture `icon` as a PNG file, the `icon-data` of its line. `None`:
/// no logo of that app, or nothing to draw. Each picture is made once and
/// kept: every tree of the menu has the same bytes, so a picture is no
/// change from one tree to the next. They are few: the apps times the
/// signs.
pub fn menu_icon(icon: Icon) -> Option<&'static [u8]> {
    /// The file of a picture; `None` for one that has nothing to draw.
    type File = Option<&'static [u8]>;
    static ICONS: OnceLock<Mutex<HashMap<Icon, File>>> = OnceLock::new();
    let mut icons = ICONS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    *icons.entry(icon).or_insert_with(|| {
        let picture = app_icons::picture(icon, MENU_ICON_SIZE)?;
        Some(Box::leak(png(picture.size, &picture.rgba).into_boxed_slice()) as &'static [u8])
    })
}

/// A PNG file of `size` × `size` pixels from the top row down, each R, G,
/// B, A. Not compressed (stored blocks): a logo of a menu is small, and
/// the program has no compressor.
pub fn png(size: u32, rgba: &[u8]) -> Vec<u8> {
    let row = size as usize * 4;
    // Each row: its filter (none), then its pixels.
    let mut rows = Vec::with_capacity(rgba.len() + size as usize);
    for pixels in rgba.chunks_exact(row.max(1)) {
        rows.push(0);
        rows.extend_from_slice(pixels);
    }
    // A zlib stream of stored blocks: a block holds up to 65535 bytes, and
    // says whether it is the last, its length and the length inverted.
    let mut data = vec![0x78, 0x01];
    let blocks = rows.len().div_ceil(0xffff).max(1);
    for index in 0..blocks {
        let block = &rows[index * 0xffff..rows.len().min((index + 1) * 0xffff)];
        let length = block.len() as u16;
        data.push(u8::from(index + 1 == blocks));
        data.extend(length.to_le_bytes());
        data.extend((!length).to_le_bytes());
        data.extend_from_slice(block);
    }
    data.extend(adler32(&rows).to_be_bytes());

    // 8 bits for each of R, G, B and A; not interlaced.
    let mut header = [size.to_be_bytes(), size.to_be_bytes()].concat();
    header.extend([8, 6, 0, 0, 0]);
    let mut file = b"\x89PNG\r\n\x1a\n".to_vec();
    for (kind, body) in [
        (b"IHDR", header.as_slice()),
        (b"IDAT", data.as_slice()),
        (b"IEND", &[]),
    ] {
        file.extend((body.len() as u32).to_be_bytes());
        let start = file.len();
        file.extend(kind);
        file.extend(body);
        file.extend(crc32(&file[start..]).to_be_bytes());
    }
    file
}

/// The CRC-32 of a chunk of a PNG file.
fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = u32::MAX;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320 & (crc & 1).wrapping_neg());
        }
    }
    !crc
}

/// The Adler-32 of the bytes of a zlib stream.
fn adler32(bytes: &[u8]) -> u32 {
    let (mut low, mut high) = (1u32, 0u32);
    for byte in bytes {
        low = (low + u32::from(*byte)) % 65521;
        high = (high + low) % 65521;
    }
    high << 16 | low
}

/// One image of the icon: `size` × `size` pixels, ARGB in network byte
/// order, as `IconPixmap` of a StatusNotifierItem has them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pixmap {
    pub size: i32,
    pub argb: Vec<u8>,
}

impl Pixmap {
    /// The pixels as RGBA, for the `image-data` of a notification.
    pub fn rgba(&self) -> Vec<u8> {
        self.argb
            .chunks_exact(4)
            .flat_map(|pixel| [pixel[1], pixel[2], pixel[3], pixel[0]])
            .collect()
    }
}

/// The images of a pixmaps file: for each size, the size (2 bytes), the
/// count of runs (4 bytes), then the runs: a count of equal pixels (1 byte)
/// and the pixel (A, R, G, B). All numbers big-endian. `None`: not such a
/// file.
pub fn pixmaps(bytes: &[u8]) -> Option<Vec<Pixmap>> {
    let mut images = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let size = u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?);
        let runs = u32::from_be_bytes(bytes.get(at + 2..at + 6)?.try_into().ok()?);
        at += 6;
        let pixels = usize::from(size) * usize::from(size);
        let mut argb = Vec::with_capacity(pixels * 4);
        for _ in 0..runs {
            let run = bytes.get(at..at + 5)?;
            for _ in 0..run[0] {
                argb.extend_from_slice(&run[1..5]);
            }
            at += 5;
        }
        if argb.len() != pixels * 4 {
            return None;
        }
        images.push(Pixmap {
            size: i32::from(size),
            argb,
        });
    }
    (!images.is_empty()).then_some(images)
}

/// The images of an `.ico` file that are no PNG, as pixmaps, the smallest
/// first: the icon of a deployment for a panel.
pub fn ico_pixmaps(ico: &[u8]) -> Vec<Pixmap> {
    let mut images: Vec<Pixmap> = super::ico_images(ico)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(_, image)| {
            let (size, rgba) = super::badge::dib_rgba(image)?;
            Some(Pixmap {
                size: i32::try_from(size).ok()?,
                argb: rgba
                    .chunks_exact(4)
                    .flat_map(|pixel| [pixel[3], pixel[0], pixel[1], pixel[2]])
                    .collect(),
            })
        })
        .collect();
    images.sort_by_key(|image| image.size);
    images
}

/// The dialog helper of a desktop: a program of its own, in the theme of
/// the desktop, so that this program links no toolkit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Helper {
    /// GNOME and the desktops of GTK.
    Zenity,
    /// KDE Plasma.
    Kdialog,
}

impl Helper {
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn program(self) -> &'static str {
        match self {
            Self::Zenity => "zenity",
            Self::Kdialog => "kdialog",
        }
    }

    /// A question with two buttons. Exit code 0: the first.
    pub fn question(self, title: &str, text: &str, yes: &str, no: &str) -> Vec<String> {
        match self {
            Self::Zenity => vec![
                "--question".to_owned(),
                format!("--title={title}"),
                format!("--text={text}"),
                format!("--ok-label={yes}"),
                format!("--cancel-label={no}"),
                "--no-markup".to_owned(),
            ],
            Self::Kdialog => vec![
                "--title".to_owned(),
                title.to_owned(),
                "--yes-label".to_owned(),
                yes.to_owned(),
                "--no-label".to_owned(),
                no.to_owned(),
                "--yesno".to_owned(),
                text.to_owned(),
            ],
        }
    }

    /// A text with an OK button.
    pub fn message(self, title: &str, text: &str) -> Vec<String> {
        match self {
            Self::Zenity => vec![
                "--info".to_owned(),
                format!("--title={title}"),
                format!("--text={text}"),
                "--no-markup".to_owned(),
            ],
            Self::Kdialog => vec![
                "--title".to_owned(),
                title.to_owned(),
                "--msgbox".to_owned(),
                text.to_owned(),
            ],
        }
    }

    /// The text of a file in a box that the person can select and copy
    /// from: the details of a run.
    pub fn text_file(self, title: &str, file: &Path) -> Vec<String> {
        match self {
            Self::Zenity => vec![
                "--text-info".to_owned(),
                format!("--title={title}"),
                format!("--filename={}", file.display()),
                "--width=640".to_owned(),
                "--height=420".to_owned(),
            ],
            Self::Kdialog => vec![
                "--title".to_owned(),
                title.to_owned(),
                "--textbox".to_owned(),
                file.display().to_string(),
                "640".to_owned(),
                "420".to_owned(),
            ],
        }
    }

    /// A question for a text: one field that holds `text`, and two
    /// buttons. Exit code 0: the first, and the helper prints the text of
    /// the field on a line.
    pub fn entry(self, title: &str, label: &str, text: &str, yes: &str, no: &str) -> Vec<String> {
        match self {
            Self::Zenity => vec![
                "--entry".to_owned(),
                format!("--title={title}"),
                format!("--text={label}"),
                format!("--entry-text={text}"),
                format!("--ok-label={yes}"),
                format!("--cancel-label={no}"),
            ],
            Self::Kdialog => vec![
                "--title".to_owned(),
                title.to_owned(),
                "--ok-label".to_owned(),
                yes.to_owned(),
                "--cancel-label".to_owned(),
                no.to_owned(),
                "--inputbox".to_owned(),
                label.to_owned(),
                text.to_owned(),
            ],
        }
    }

    /// A list to choose one line of, under `text`, and two buttons. Exit
    /// code 0: the first, and the helper prints the place of the line
    /// (from 0) on a line.
    pub fn list(
        self,
        title: &str,
        text: &str,
        rows: &[String],
        yes: &str,
        no: &str,
    ) -> Vec<String> {
        match self {
            Self::Zenity => {
                // A hidden first column holds the place of each line, and
                // is what the helper prints.
                let mut arguments = vec![
                    "--list".to_owned(),
                    // A name may have `&` or `<`: not markup.
                    "--no-markup".to_owned(),
                    format!("--title={title}"),
                    format!("--text={text}"),
                    format!("--ok-label={yes}"),
                    format!("--cancel-label={no}"),
                    "--hide-header".to_owned(),
                    "--column=place".to_owned(),
                    "--column=line".to_owned(),
                    "--hide-column=1".to_owned(),
                    "--print-column=1".to_owned(),
                    "--width=520".to_owned(),
                    "--height=320".to_owned(),
                ];
                for (place, row) in rows.iter().enumerate() {
                    arguments.push(place.to_string());
                    arguments.push(row.clone());
                }
                arguments
            }
            Self::Kdialog => {
                // The tag of each line is its place.
                let mut arguments = vec![
                    "--title".to_owned(),
                    title.to_owned(),
                    "--ok-label".to_owned(),
                    yes.to_owned(),
                    "--cancel-label".to_owned(),
                    no.to_owned(),
                    "--menu".to_owned(),
                    text.to_owned(),
                ];
                for (place, row) in rows.iter().enumerate() {
                    arguments.push(place.to_string());
                    arguments.push(row.clone());
                }
                arguments
            }
        }
    }

    /// The dialog of the desktop that chooses one file, opened in `folder`.
    /// `filters`: what a person reads for each kind of file, and the
    /// pattern of its names. Exit code 0: the helper prints the path of the
    /// file on a line.
    pub fn file(self, title: &str, folder: &Path, filters: &[(String, String)]) -> Vec<String> {
        match self {
            Self::Zenity => {
                let mut arguments = vec![
                    "--file-selection".to_owned(),
                    format!("--title={title}"),
                    // The `/` at the end: a folder to open in, not a file
                    // to choose.
                    format!("--filename={}/", folder.display()),
                ];
                arguments.extend(
                    filters
                        .iter()
                        .map(|(label, pattern)| format!("--file-filter={label} | {pattern}")),
                );
                arguments
            }
            Self::Kdialog => {
                // `pattern|label` on a line each. The dialog adds the
                // pattern in brackets itself: the label goes without its
                // own.
                let filters: Vec<String> = filters
                    .iter()
                    .map(|(label, pattern)| {
                        let label = label
                            .strip_suffix(&format!(" ({pattern})"))
                            .unwrap_or(label);
                        format!("{pattern}|{label}")
                    })
                    .collect();
                vec![
                    "--title".to_owned(),
                    title.to_owned(),
                    "--getopenfilename".to_owned(),
                    folder.display().to_string(),
                    filters.join("\n"),
                ]
            }
        }
    }
}

/// What a helper printed for a text or a file: its first line. `None`: it
/// printed nothing.
pub fn helper_answer(printed: &str) -> Option<String> {
    let line = printed.lines().next()?;
    (!line.is_empty()).then(|| line.to_owned())
}

/// The Downloads folder of the person, where the dialog that chooses a
/// profile opens. `said`: what `xdg-user-dir DOWNLOAD` printed, which is
/// the home folder itself where the desktop names no such folder. Else
/// `~/Downloads`.
// Its test has Linux paths: the test build of Windows does not use it.
#[cfg_attr(windows, allow(dead_code))]
pub fn downloads_folder(home: &Path, said: Option<&str>) -> PathBuf {
    said.map(str::trim)
        .map(Path::new)
        .filter(|folder| folder.is_absolute() && *folder != home)
        .map_or_else(|| home.join("Downloads"), Path::to_owned)
}

/// The helpers to try, in their order: the desktop's own first
/// (`XDG_CURRENT_DESKTOP` names KDE: `kdialog`).
pub fn helpers(current_desktop: Option<&str>) -> [Helper; 2] {
    let kde = current_desktop.is_some_and(|desktops| {
        desktops
            .split(':')
            .any(|desktop| desktop.eq_ignore_ascii_case("KDE"))
    });
    if kde {
        [Helper::Kdialog, Helper::Zenity]
    } else {
        [Helper::Zenity, Helper::Kdialog]
    }
}

/// The locale that the helper gets: the texts are UTF-8, which a helper in
/// the C locale refuses ("…" in a step). `None`: the one of the session,
/// which reads UTF-8. The values: `LC_ALL`, `LC_CTYPE`, `LANG`; the first
/// that is set decides, as in the C library.
pub fn helper_locale(values: [Option<&str>; 3]) -> Option<&'static str> {
    let decides = values
        .into_iter()
        .flatten()
        .find(|value| !value.is_empty())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let utf8 = decides.contains("utf-8") || decides.contains("utf8");
    (!utf8).then_some("C.UTF-8")
}

/// The text of "Show status…" in a dialog: the title, the body in one
/// style of text (the code in its sentence, the address on a line of its
/// own), the address of the Connect page when the run offers it (a dialog
/// has no button for it), then each step with its state and the note under
/// it.
pub fn status_text(view: &View) -> String {
    let mut lines = vec![view.title.clone()];
    lines.extend(view.plain_body.clone());
    lines.extend(view.page.clone());
    if !view.rows.is_empty() {
        lines.push(String::new());
    }
    for row in &view.rows {
        let indent = if row.indent { "    " } else { "" };
        if row.state.is_empty() {
            lines.push(format!("{indent}{}", row.label));
        } else {
            lines.push(format!("{indent}{}: {}", row.label, row.state));
        }
        if let Some(note) = &row.note {
            lines.push(format!("{indent}    {note}"));
        }
    }
    lines.join("\n")
}

/// The XDG autostart entry that starts the tray icon of `program` at login.
/// `name`: what the current deployment calls the desktop app, for the
/// desktops that list what starts at login. `None`: the path cannot be
/// written in an entry.
pub fn autostart_entry(program: &Path, name: &str) -> Option<String> {
    let name = super::launcher::entry_name(name);
    let program = program
        .to_str()
        .filter(|text| !text.contains(['\n', '\r', '\0']))?;
    let exec: Vec<String> = [program, "tray", "--foreground"]
        .into_iter()
        .map(exec_word)
        .collect();
    Some(format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name={name}\n\
         Comment=The tray icon of {name}\n\
         Exec={}\n\
         Terminal=false\n\
         NoDisplay=true\n\
         X-GNOME-Autostart-enabled=true\n",
        exec.join(" ")
    ))
}

/// The terminals a link opens where nothing else can show a question, in
/// the order they are tried, with the words before the command.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const TERMINALS: &[(&str, &[&str])] = &[
    ("xdg-terminal-exec", &[]),
    ("x-terminal-emulator", &["-e"]),
    ("kgx", &["--"]),
    ("gnome-terminal", &["--"]),
    ("konsole", &["-e"]),
    ("xfce4-terminal", &["-x"]),
    ("mate-terminal", &["-x"]),
    ("lxterminal", &["-e"]),
    ("xterm", &["-e"]),
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::apps::listed_ids;
    use crate::tray::model::{
        self, AppLine, AppStatus, Bridge, ContextLine, Contexts, PRODUCT, Sign, State, Step,
    };

    fn state() -> State {
        let context = |name: &str, current: bool| ContextLine {
            name: name.to_owned(),
            base_url: format!("https://{name}"),
            current,
            connected: current,
        };
        State {
            product: PRODUCT.to_owned(),
            contexts: Contexts::Ready(vec![context("prod", true), context("my_staging", false)]),
            reach: model::Reach::Reachable,
            apps: vec![
                AppLine {
                    id: "claude-code",
                    label: "Claude Code",
                    status: AppStatus::Connecting,
                    setup: None,
                    failed_run: true,
                    run: vec![Step {
                        label: "Approval in the browser".to_owned(),
                        state: "Working…".to_owned(),
                        sign: Sign::Working,
                        note: Some("Check that the page shows the code ABCD-1234.".to_owned()),
                    }],
                },
                AppLine {
                    id: "codex",
                    label: "Codex",
                    status: AppStatus::NotConnected,
                    setup: None,
                    failed_run: false,
                    run: Vec::new(),
                },
            ],
            bridge: Bridge::Stopped,
            update: None,
            updating: false,
            checking: false,
            switching: false,
            busy: false,
            at_login: true,
            keeps_setups: false,
            upload: false,
            signs: false,
        }
    }

    /// The tree as text: `id label [props]`, children indented.
    fn drawn(node: &Node, indent: &str, lines: &mut Vec<String>) {
        let properties: Vec<String> = node
            .properties()
            .into_iter()
            .filter(|(name, _)| *name != "label")
            .map(|(name, value)| match value {
                Property::Text(text) => format!("{name}={text}"),
                Property::Flag(flag) => format!("{name}={flag}"),
                Property::Number(number) => format!("{name}={number}"),
                // The app whose logo it is.
                Property::Bytes(bytes) => {
                    let id = listed_ids()
                        .find(|id| menu_icon(Icon::app(id)) == Some(bytes))
                        .expect("the logo of an app");
                    format!("{name}={id}")
                }
            })
            .collect();
        lines.push(format!(
            "{indent}{} {} [{}]",
            node.id,
            node.label,
            properties.join(" ")
        ));
        for child in &node.children {
            drawn(child, &format!("{indent}  "), lines);
        }
    }

    /// A host keeps its id when a run starts and ends and when it connects
    /// or disconnects, also when the name that its line shows is not the
    /// name of its context: the panel changes the line in place.
    #[test]
    fn a_host_keeps_its_id_through_a_run_and_a_switch() {
        let host = |connected: bool| ContextLine {
            name: "127.0.0.1-3611".to_owned(),
            base_url: "http://127.0.0.1:3611".to_owned(),
            current: true,
            connected,
        };
        let mut ids = Ids::default();
        let mut first_line = |state: &State| {
            let tree = layout(&model::menu(state), &mut ids);
            let line = tree.children.first().expect("the line of the host");
            (line.id, line.label.clone(), line.action.clone())
        };
        let mut busy = state();
        busy.contexts = Contexts::Ready(vec![host(true)]);
        let mut idle = busy.clone();
        idle.apps[0].status = AppStatus::Connected;
        idle.apps[0].run = Vec::new();
        let mut disconnected = idle.clone();
        disconnected.contexts = Contexts::Ready(vec![host(false)]);

        let (during, label, action) = first_line(&busy);
        assert_eq!(
            (label.as_str(), action),
            ("127.0.0.1:3611 · Connected", None)
        );
        let (after, _, action) = first_line(&idle);
        assert!(matches!(action, Some(Action::DisconnectContext { .. })));
        let (off, label, action) = first_line(&disconnected);
        assert_eq!(label, "127.0.0.1:3611 · Disconnected");
        assert!(matches!(action, Some(Action::ConnectContext { .. })));
        assert_eq!((during, after), (off, off));
    }

    /// The menu of the model goes to the desktop as it is: the same lines,
    /// the submenus with their detail after a tab, the notes greyed, the
    /// check marks, and the logo of its app on the line of each app and on
    /// no other.
    #[test]
    fn the_menu_tree_is_the_model_with_its_marks() {
        let mut ids = Ids::default();
        let tree = layout(&model::menu(&state()), &mut ids);
        let mut lines = Vec::new();
        drawn(&tree, "", &mut lines);
        assert_eq!(
            lines,
            [
                "0  [children-display=submenu]",
                "  1 prod · Connected [enabled=false]",
                "  2 my__staging · Disconnected [enabled=false]",
                "  3 Manage hosts… []",
                "  4  [type=separator]",
                "  5 Connect all [enabled=false]",
                "  6  [type=separator]",
                "  7 Clients · Working… [children-display=submenu]",
                "    8 Claude Code\tConnecting… [icon-data=claude-code children-display=submenu]",
                "      9 Approval in the browser\tWorking… [enabled=false]",
                "      10 Check that the page shows the code ABCD-1234. [enabled=false]",
                "      11  [type=separator]",
                "      12 Show status… []",
                "      13 Cancel []",
                "    14 Codex\tNot connected [icon-data=codex children-display=submenu]",
                "      15 Connect []",
                "    16  [type=separator]",
                "    17 More clients… []",
                "  18 Local MCP bridge [children-display=submenu]",
                "    19 Stopped [enabled=false]",
                "    20 Start []",
                "  21  [type=separator]",
                "  22 Check for updates []",
                "  23 Start at login [toggle-type=checkmark toggle-state=1]",
                "  24 Quit []",
            ]
        );
        assert_eq!(
            tree.find(15).and_then(|node| node.action.clone()),
            Some(Action::Connect { app: "codex" })
        );
        // While a run is in work, the hosts do nothing, nor do the notes;
        // the hosts window opens all the same.
        for id in [1, 2, 5, 19] {
            assert_eq!(tree.find(id).and_then(|node| node.action.clone()), None);
        }
        assert_eq!(
            tree.find(3).and_then(|node| node.action.clone()),
            Some(Action::ManageHosts)
        );

        // With no run in work, a click on a host connects or disconnects
        // it, and "Connect all" is at the top, over the clients.
        let mut idle = state();
        idle.apps[0].status = AppStatus::Connected;
        idle.apps[0].run = Vec::new();
        let tree = layout(&model::menu(&idle), &mut Ids::default());
        let action_at = |path: &[&str]| {
            let mut node = &tree;
            for label in path {
                node = node
                    .children
                    .iter()
                    .find(|child| child.label.split('\t').next() == Some(label))
                    .unwrap_or_else(|| panic!("no line {label}"));
            }
            node.action.clone()
        };
        let name = |name: &str| name.to_owned();
        assert_eq!(
            action_at(&["prod · Connected"]),
            Some(Action::DisconnectContext { name: name("prod") })
        );
        assert_eq!(
            action_at(&["my__staging · Disconnected"]),
            Some(Action::UseContext {
                name: name("my_staging")
            })
        );
        assert_eq!(action_at(&["Connect all"]), Some(Action::ConnectAll));
        let top: Vec<&str> = tree
            .children
            .iter()
            .map(|node| node.label.as_str())
            .collect();
        assert_eq!(
            top[..7],
            [
                "prod · Connected",
                "my__staging · Disconnected",
                "Manage hosts…",
                "",
                "Connect all",
                "",
                "Clients · 1 connected"
            ]
        );

        // The line of a host keeps its id when its state changes.
        let mut failed = state();
        failed.reach = model::Reach::Unreachable;
        let tree = layout(&model::menu(&failed), &mut ids);
        assert_eq!(tree.find(1).expect("the line").label, "prod · Can't reach");
    }

    /// The line of an app has its logo, and keeps its id and its logo when
    /// its state changes, so the logo is no change of the menu.
    #[test]
    fn the_line_of_an_app_has_its_logo_in_every_state() {
        let mut ids = Ids::default();
        let before = layout(&model::menu(&state()), &mut ids);
        let codex = before.find(14).expect("the line of Codex");
        assert_eq!(codex.icon, Some(Icon::app("codex")));
        let png = menu_icon(Icon::app("codex")).expect("a logo");
        assert!(
            codex
                .properties()
                .contains(&("icon-data", Property::Bytes(png)))
        );

        let mut changed = state();
        // The same line in another state: no item of both trees lost or
        // changed its logo.
        changed.apps[1].status = AppStatus::Connecting;
        let after = layout(&model::menu(&changed), &mut ids);
        let Changes { changed, lost, .. } = changes(&before, &after);
        assert_eq!(
            after.find(14).expect("the same line").icon,
            Some(Icon::app("codex"))
        );
        assert!(
            changed
                .iter()
                .flat_map(|(_, properties)| properties)
                .all(|(name, _)| *name != "icon-data")
        );
        assert_eq!(lost, Vec::new());

        // On GNOME no line has one: its menu draws none on a line that
        // opens a submenu.
        assert!(shows_logos(None));
        assert!(shows_logos(Some("KDE")));
        assert!(shows_logos(Some("X-Cinnamon")));
        assert!(!shows_logos(Some("ubuntu:GNOME")));
        assert!(!shows_logos(Some("gnome")));
        fn logos(node: &Node) -> usize {
            usize::from(node.icon.is_some()) + node.children.iter().map(logos).sum::<usize>()
        }
        assert!(logos(&before) > 0);
        let plain = without_logos(before.clone());
        assert_eq!(logos(&plain), 0);
        assert_eq!(plain.children.len(), before.children.len());

        // Only the lines of the apps have one.
        fn with_icon<'n>(node: &'n Node, found: &mut Vec<&'n str>) {
            if node
                .properties()
                .iter()
                .any(|(name, _)| *name == "icon-data")
            {
                found.push(&node.label);
            }
            for child in &node.children {
                with_icon(child, found);
            }
        }
        let mut found = Vec::new();
        with_icon(&before, &mut found);
        assert_eq!(found, ["Claude Code\tConnecting…", "Codex\tNot connected"]);
    }

    /// With signs, each line with a state has the picture of it and no
    /// word for it: a client its logo with the sign, a deployment and a
    /// step the sign alone. The line of a step is not disabled, which
    /// would grey its sign, and has no action: a click does nothing. The
    /// picture changes with the state, and the line keeps its id.
    #[test]
    fn a_line_with_a_state_has_the_picture_of_its_sign() {
        let signed = |state: State| State {
            signs: true,
            ..state
        };
        let mut running = signed(state());
        running.apps[0].run = vec![Step::of("Tools", "Connecting…", Sign::Working)];
        let mut ids = Ids::default();
        let before = layout(&model::menu(&running), &mut ids);

        fn pictures<'n>(node: &'n Node, found: &mut Vec<(&'n str, Icon, bool)>) {
            if let Some(icon) = node.icon {
                let png = menu_icon(icon).expect("a picture");
                assert!(
                    node.properties()
                        .contains(&("icon-data", Property::Bytes(png))),
                    "{}",
                    node.label
                );
                found.push((&node.label, icon, node.enabled));
            }
            for child in &node.children {
                pictures(child, found);
            }
        }
        let mut found = Vec::new();
        pictures(&before, &mut found);
        let working = Icon {
            sign: Some(Sign::Working),
            ..Icon::app("claude-code")
        };
        let off = Icon {
            sign: Some(Sign::Off),
            ..Icon::app("codex")
        };
        // The hosts do nothing during the run: greyed, with their sign.
        assert_eq!(
            found,
            [
                ("prod", Icon::sign(Sign::On), false),
                ("my__staging", Icon::sign(Sign::Off), false),
                ("Clients", Icon::sign(Sign::Working), true),
                ("Claude Code", working, true),
                ("Tools", Icon::sign(Sign::Working), true),
                ("Codex", off, true),
                ("Local MCP bridge", Icon::sign(Sign::Off), true),
            ]
        );

        assert_eq!(
            labelled(&before, "Tools").and_then(|step| step.action.clone()),
            None
        );
        // The step is done: the same line, with another picture.
        fn labelled<'n>(node: &'n Node, label: &str) -> Option<&'n Node> {
            if node.label == label {
                return Some(node);
            }
            node.children
                .iter()
                .find_map(|child| labelled(child, label))
        }
        let step = labelled(&before, "Tools").expect("the line of the step").id;
        running.apps[0].run = vec![Step::of("Tools", "Connected", Sign::On)];
        let after = layout(&model::menu(&running), &mut ids);
        let done = after.find(step).expect("the same line");
        assert_eq!(
            (done.label.as_str(), done.icon),
            ("Tools", Some(Icon::sign(Sign::On)))
        );
        let Changes { changed, lost, .. } = changes(&before, &after);
        assert_eq!(lost, Vec::new());
        assert!(changed.iter().any(|(id, properties)| *id == step
            && properties.contains(&(
                "icon-data",
                Property::Bytes(menu_icon(Icon::sign(Sign::On)).expect("a picture"))
            ))));

        // Each sign is a PNG file of the size of a menu, and not the file
        // of another sign.
        let mut files = Vec::new();
        for sign in [
            Sign::On,
            Sign::Off,
            Sign::Working,
            Sign::Needs,
            Sign::Failed,
        ] {
            let file = menu_icon(Icon::sign(sign)).expect("a picture");
            let (size, pixels) = decoded(file);
            assert_eq!(size, MENU_ICON_SIZE);
            assert_eq!(
                pixels,
                app_icons::picture(Icon::sign(sign), MENU_ICON_SIZE)
                    .expect("a picture")
                    .rgba
            );
            assert!(!files.contains(&file), "{sign:?}");
            files.push(file);
        }
        assert_eq!(menu_icon(Icon::sign(Sign::Missing)), None);
    }

    /// The chunks of a PNG file: the kind and the body of each, with its
    /// length and its CRC checked.
    fn chunks(file: &[u8]) -> Vec<(&[u8], &[u8])> {
        assert_eq!(&file[..8], b"\x89PNG\r\n\x1a\n");
        let mut chunks = Vec::new();
        let mut at = 8;
        while at < file.len() {
            let length = u32::from_be_bytes(file[at..at + 4].try_into().expect("4")) as usize;
            let end = at + 8 + length;
            let crc = u32::from_be_bytes(file[end..end + 4].try_into().expect("4"));
            assert_eq!(crc, crc32(&file[at + 4..end]));
            chunks.push((&file[at + 4..at + 8], &file[at + 8..end]));
            at = end + 4;
        }
        chunks
    }

    /// The bytes of a zlib stream of stored blocks, with its header, the
    /// length of each block and its Adler-32 checked.
    fn stored(stream: &[u8]) -> Vec<u8> {
        // Deflate with a window of 32 KB; the two bytes divide by 31.
        assert_eq!(stream[0], 0x78);
        assert_eq!(u16::from_be_bytes([stream[0], stream[1]]) % 31, 0);
        let mut bytes = Vec::new();
        let mut at = 2;
        loop {
            // Stored, not compressed: the two bits after the last-block bit.
            let last = stream[at];
            assert!(last <= 1, "a stored block");
            let length = u16::from_le_bytes([stream[at + 1], stream[at + 2]]);
            let inverted = u16::from_le_bytes([stream[at + 3], stream[at + 4]]);
            assert_eq!(length, !inverted);
            at += 5;
            bytes.extend_from_slice(&stream[at..at + usize::from(length)]);
            at += usize::from(length);
            if last == 1 {
                break;
            }
        }
        assert_eq!(
            u32::from_be_bytes(stream[at..].try_into().expect("the end of the stream")),
            adler32(&bytes)
        );
        bytes
    }

    /// The pixels of a PNG file that [`png`] made, and its size.
    fn decoded(file: &[u8]) -> (u32, Vec<u8>) {
        let chunks = chunks(file);
        let kinds: Vec<&[u8]> = chunks.iter().map(|(kind, _)| *kind).collect();
        assert_eq!(kinds, [b"IHDR", b"IDAT", b"IEND"]);
        let header = chunks[0].1;
        let size = u32::from_be_bytes(header[..4].try_into().expect("4"));
        assert_eq!(header[4..8], header[..4], "a square");
        // 8 bits, RGBA, deflate, no filter method, not interlaced.
        assert_eq!(header[8..], [8, 6, 0, 0, 0]);
        assert_eq!(chunks[2].1, b"");
        let rows = stored(chunks[1].1);
        let row = size as usize * 4 + 1;
        assert_eq!(rows.len(), row * size as usize);
        let pixels = rows
            .chunks_exact(row)
            .flat_map(|row| {
                assert_eq!(row[0], 0, "no filter");
                row[1..].to_vec()
            })
            .collect();
        (size, pixels)
    }

    #[test]
    fn a_png_file_holds_the_pixels_with_its_checksums() {
        // The checksums, by the values that everyone knows.
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        assert_eq!(crc32(b"IEND"), 0xae42_6082);
        assert_eq!(adler32(b"Wikipedia"), 0x11e6_0398);

        let rgba = [
            255, 0, 0, 255, 0, 255, 0, 128, //
            0, 0, 255, 1, 0, 0, 0, 0,
        ];
        let file = png(2, &rgba);
        assert_eq!(decoded(&file), (2, rgba.to_vec()));
        // The whole file, with the checksums that zlib gives for it.
        #[rustfmt::skip]
        assert_eq!(
            file,
            [
                0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n',
                0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0,
                0x72, 0xb6, 0x0d, 0x24,
                0, 0, 0, 29, b'I', b'D', b'A', b'T', 0x78, 0x01, 1, 18, 0, 0xed, 0xff,
                0, 255, 0, 0, 255, 0, 255, 0, 128,
                0, 0, 0, 255, 1, 0, 0, 0, 0,
                0x35, 0xe6, 0x04, 0x7e,
                0xe7, 0x49, 0x58, 0x31,
                0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82,
            ]
        );

        // More rows than one stored block holds: two blocks.
        let large: Vec<u8> = (0..128 * 128 * 4)
            .map(|index| (index % 251) as u8)
            .collect();
        let file = png(128, &large);
        assert_eq!(decoded(&file), (128, large));
        let data = chunks(&file)[1].1;
        assert_eq!(data[2], 0, "not the last block");
        assert_eq!(data[3..5], [0xff, 0xff]);
        assert_eq!(data[2 + 5 + 0xffff], 1, "the last block");
    }

    #[test]
    fn every_app_has_its_logo_as_a_png_file_for_the_menu() {
        for id in listed_ids() {
            let file = menu_icon(Icon::app(id)).unwrap_or_else(|| panic!("{id}"));
            let (size, pixels) = decoded(file);
            assert_eq!(size, MENU_ICON_SIZE);
            let logo = app_icons::logo(id, MENU_ICON_SIZE).expect("a logo");
            assert_eq!((logo.size, &logo.rgba), (size, &pixels), "{id}");
            // The same bytes each time: a tree compares them.
            assert!(std::ptr::eq(
                file,
                menu_icon(Icon::app(id)).expect("a logo")
            ));
        }
        assert_eq!(menu_icon(Icon::app("no-such-app")), None);
    }

    /// An item keeps its id when the menu changes around it; an item that
    /// goes takes its id with it, so a click on an old menu reaches nothing
    /// else.
    #[test]
    fn an_item_keeps_its_id_while_the_menu_changes() {
        let mut ids = Ids::default();
        let before = layout(&model::menu(&state()), &mut ids);
        let connect_codex = before
            .find(15)
            .expect("the item")
            .action
            .clone()
            .expect("an action");
        let quit = 24;

        let mut changed = state();
        changed.apps.remove(0);
        changed.update = Some(Some("0.3.1".to_owned()));
        let after = layout(&model::menu(&changed), &mut ids);
        let find = |action: &Action| {
            fn walk<'n>(node: &'n Node, action: &Action) -> Option<&'n Node> {
                if node.action.as_ref() == Some(action) {
                    return Some(node);
                }
                node.children.iter().find_map(|child| walk(child, action))
            }
            walk(&after, action).map(|node| node.id)
        };
        assert_eq!(find(&connect_codex), Some(15));
        assert_eq!(find(&Action::Quit), Some(quit));
        // The Cancel of Claude Code is gone, and its id is no other item.
        assert!(after.find(13).is_none());
        // The update is a new item with a new id.
        assert!(find(&Action::Update).is_some_and(|id| id > quit));

        // A switch keeps its id when it turns off.
        changed.at_login = false;
        let after = layout(&model::menu(&changed), &mut ids);
        let switch = after.find(23).expect("the start at login");
        assert_eq!(switch.action, Some(Action::AtLogin { on: true }));
        assert_eq!(switch.toggle, Some(Toggle::Check(false)));
    }

    /// The items that stay get their new properties apart from the layout;
    /// new items come with the layout.
    #[test]
    fn the_changes_of_the_items_that_stay_are_listed_apart() {
        let mut ids = Ids::default();
        let before = layout(&model::menu(&state()), &mut ids);

        let mut changed = state();
        changed.at_login = false;
        changed.apps[1].status = model::AppStatus::Connecting;
        let after = layout(&model::menu(&changed), &mut ids);
        let Changes {
            changed: new,
            lost,
            parents,
        } = changes(&before, &after);
        let app = before
            .children
            .iter()
            .flat_map(|node| &node.children)
            .find(|node| node.label.starts_with("Codex"))
            .expect("the line of the app");
        let label = after.find(app.id).expect("the same line").label.clone();
        assert!(label.contains("Connecting"), "{label}");
        assert!(new.contains(&(app.id, vec![("label", Property::Text(label))])));
        assert!(new.contains(&(23, vec![("toggle-state", Property::Number(0))])));
        // Items that the layout brings are not among them.
        assert!(new.iter().all(|(id, _)| before.find(*id).is_some()));
        assert_eq!(lost, Vec::new());
        // The app has the steps of its run now: its submenu is read again.
        assert_eq!(parents, [app.id]);
        assert_eq!(changes(&before, &before), Changes::default());
    }

    /// A reading of one level leaves out the items of the submenus under it;
    /// a reading of every level leaves out none.
    #[test]
    fn the_submenus_that_a_reading_leaves_out() {
        let tree = layout(&model::menu(&state()), &mut Ids::default());
        let submenus: Vec<i32> = tree
            .children
            .iter()
            .filter(|node| node.submenu)
            .map(|node| node.id)
            .collect();
        assert_eq!(submenus, [7, 18]);
        assert_eq!(unread_submenus(&tree, 1), submenus);
        assert_eq!(unread_submenus(&tree, -1), Vec::<i32>::new());
        assert_eq!(unread_submenus(&tree, 0), Vec::<i32>::new());
        // The apps are one level down, behind the line of the clients. The
        // hosts are lines of the top, with nothing behind them.
        assert_eq!(unread_submenus(&tree, 2), [8, 14]);
        assert_eq!(unread_submenus(&tree, 3), Vec::<i32>::new());
    }

    #[test]
    fn the_pixmaps_have_every_size_the_panels_ask_for() {
        let images =
            pixmaps(include_bytes!("../../assets/archestra-tray.pixmaps")).expect("pixmaps");
        let sizes: Vec<i32> = images.iter().map(|image| image.size).collect();
        assert_eq!(sizes, [16, 20, 22, 24, 32, 40, 44, 48, 64, 96, 128]);
        for image in &images {
            let side = image.size as usize;
            assert_eq!(image.argb.len(), side * side * 4);
            let pixel =
                |x: usize, y: usize| &image.argb[(y * side + x) * 4..(y * side + x) * 4 + 4];
            // The corners of the tile are clear, its middle is opaque: the
            // white mark on the dark tile reads on a light and a dark panel.
            assert_eq!(pixel(0, 0)[0], 0, "{side}");
            assert_eq!(pixel(side / 2, side / 2)[0], 255, "{side}");
        }
        let rgba = images[0].rgba();
        assert_eq!(&rgba[..4], &[0, 0, 0, 0]);
        assert_eq!(
            pixmaps(b"\x00\x02\x00\x00\x00\x01\x03\xff\x00\x00\x00"),
            None
        );
        assert_eq!(pixmaps(b""), None);
    }

    #[test]
    fn the_helper_of_the_desktop_comes_first_and_shows_plain_text() {
        assert_eq!(
            helpers(Some("ubuntu:GNOME")),
            [Helper::Zenity, Helper::Kdialog]
        );
        assert_eq!(helpers(Some("KDE")), [Helper::Kdialog, Helper::Zenity]);
        assert_eq!(helpers(None), [Helper::Zenity, Helper::Kdialog]);
        assert_eq!(
            Helper::Zenity.question("Archestra", "Disconnect <Codex>?", "Disconnect", "Cancel"),
            [
                "--question",
                "--title=Archestra",
                "--text=Disconnect <Codex>?",
                "--ok-label=Disconnect",
                "--cancel-label=Cancel",
                "--no-markup",
            ]
        );
        assert_eq!(
            Helper::Kdialog.question("Archestra", "Disconnect Codex?", "Disconnect", "Cancel"),
            [
                "--title",
                "Archestra",
                "--yes-label",
                "Disconnect",
                "--no-label",
                "Cancel",
                "--yesno",
                "Disconnect Codex?",
            ]
        );
        assert_eq!(
            Helper::Kdialog.message("Archestra", "Open the Connect page."),
            ["--title", "Archestra", "--msgbox", "Open the Connect page."]
        );
        assert!(
            Helper::Zenity
                .text_file("Archestra", Path::new("/tmp/details.txt"))
                .contains(&"--filename=/tmp/details.txt".to_owned())
        );
        // A list: each line with its place, which the helper prints.
        let rows = [
            "prod · Connected".to_owned(),
            "Add from profile…".to_owned(),
        ];
        let zenity = Helper::Zenity.list("Hosts", "Choose a host.", &rows, "Choose", "Close");
        // A name may have `&`: the text is plain, as in the other dialogs.
        assert!(zenity.starts_with(&[
            "--list".to_owned(),
            "--no-markup".to_owned(),
            "--title=Hosts".to_owned()
        ]));
        assert!(zenity.contains(&"--print-column=1".to_owned()));
        assert!(zenity.contains(&"--hide-column=1".to_owned()));
        assert!(zenity.ends_with(&[
            "0".to_owned(),
            "prod · Connected".to_owned(),
            "1".to_owned(),
            "Add from profile…".to_owned(),
        ]));
        assert_eq!(
            Helper::Kdialog.list("Hosts", "Choose a host.", &rows, "Choose", "Close"),
            [
                "--title",
                "Hosts",
                "--ok-label",
                "Choose",
                "--cancel-label",
                "Close",
                "--menu",
                "Choose a host.",
                "0",
                "prod · Connected",
                "1",
                "Add from profile…",
            ]
        );
    }

    #[test]
    fn the_icon_of_a_deployment_gives_the_pixmaps_of_a_panel() {
        let images = ico_pixmaps(crate::tray::ICON);
        let sizes: Vec<i32> = images.iter().map(|image| image.size).collect();
        assert_eq!(sizes, [16, 20, 24, 28, 32, 36, 40, 48, 56]);
        for image in &images {
            assert_eq!(image.argb.len(), (image.size * image.size * 4) as usize);
        }
        // The middle of the logo is opaque: alpha comes first.
        let largest = images.last().expect("an image");
        let middle = ((largest.size / 2) * largest.size + largest.size / 2) as usize * 4;
        assert_eq!(largest.argb[middle], 0xff);
        assert!(ico_pixmaps(b"not an icon").is_empty());
    }

    #[test]
    fn a_helper_asks_for_a_name_and_for_a_file() {
        assert_eq!(
            Helper::Zenity.entry(
                "Rename deployment",
                "Name:",
                "My company",
                "Rename",
                "Cancel"
            ),
            [
                "--entry",
                "--title=Rename deployment",
                "--text=Name:",
                "--entry-text=My company",
                "--ok-label=Rename",
                "--cancel-label=Cancel",
            ]
        );
        assert_eq!(
            Helper::Kdialog.entry(
                "Rename deployment",
                "Name:",
                "My company",
                "Rename",
                "Cancel"
            ),
            [
                "--title",
                "Rename deployment",
                "--ok-label",
                "Rename",
                "--cancel-label",
                "Cancel",
                "--inputbox",
                "Name:",
                "My company",
            ]
        );
        let filters = [
            (
                "Acme AI profile (archestra-context*.json)".to_owned(),
                "archestra-context*.json".to_owned(),
            ),
            ("All files".to_owned(), "*".to_owned()),
        ];
        let folder = Path::new("/home/me/Downloads");
        assert_eq!(
            Helper::Zenity.file("Choose the profile of the deployment", folder, &filters),
            [
                "--file-selection",
                "--title=Choose the profile of the deployment",
                "--filename=/home/me/Downloads/",
                "--file-filter=Acme AI profile (archestra-context*.json) | archestra-context*.json",
                "--file-filter=All files | *",
            ]
        );
        assert_eq!(
            Helper::Kdialog.file("Choose the profile of the deployment", folder, &filters),
            [
                "--title",
                "Choose the profile of the deployment",
                "--getopenfilename",
                "/home/me/Downloads",
                "archestra-context*.json|Acme AI profile\n*|All files",
            ]
        );
        // The answer is the first line that the helper prints.
        assert_eq!(
            helper_answer("/home/me/Downloads/archestra-context (1).json\n").as_deref(),
            Some("/home/me/Downloads/archestra-context (1).json")
        );
        assert_eq!(
            helper_answer(" My company \n").as_deref(),
            Some(" My company ")
        );
        assert_eq!(helper_answer("\n"), None);
        assert_eq!(helper_answer(""), None);
    }

    // Linux paths: on Windows, "/data/downloads" is not absolute.
    #[cfg(not(windows))]
    #[test]
    fn the_file_dialog_opens_in_the_downloads_folder() {
        let home = Path::new("/home/me");
        for (said, folder) in [
            (
                Some("/home/me/Téléchargements\n"),
                "/home/me/Téléchargements",
            ),
            (Some("/data/downloads"), "/data/downloads"),
            // No such folder is named: `xdg-user-dir` prints the home folder.
            (Some("/home/me\n"), "/home/me/Downloads"),
            (Some(""), "/home/me/Downloads"),
            (Some("Downloads"), "/home/me/Downloads"),
            (None, "/home/me/Downloads"),
        ] {
            assert_eq!(downloads_folder(home, said), Path::new(folder), "{said:?}");
        }
    }

    #[test]
    fn a_helper_reads_utf_8_even_from_a_session_in_the_c_locale() {
        assert_eq!(helper_locale([None, None, Some("en_US.UTF-8")]), None);
        assert_eq!(helper_locale([Some(""), None, Some("de_DE.utf8")]), None);
        assert_eq!(helper_locale([None, Some("C.UTF-8"), Some("C")]), None);
        assert_eq!(helper_locale([None, None, None]), Some("C.UTF-8"));
        assert_eq!(
            helper_locale([Some("C"), None, Some("en_US.UTF-8")]),
            Some("C.UTF-8")
        );
        assert_eq!(helper_locale([None, Some("POSIX"), None]), Some("C.UTF-8"));
    }

    #[test]
    fn the_status_in_a_dialog_lists_the_steps_and_their_notes() {
        let view = View {
            title: "Claude Code needs a sign-in".to_owned(),
            body: Some("It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Archestra icon.".to_owned()),
            code: None,
            address: None,
            plain_body: Some("It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Archestra icon.".to_owned()),
            rows: vec![
                crate::tray::status::Row {
                    label: "Tools".to_owned(),
                    state: "Connected".to_owned(),
                    sign: Sign::On,
                    attention: false,
                    note: None,
                    indent: false,
                },
                crate::tray::status::Row {
                    label: "Plugins".to_owned(),
                    state: "Needs a step".to_owned(),
                    sign: Sign::Needs,
                    attention: true,
                    note: Some("Install the plugin.".to_owned()),
                    indent: false,
                },
                crate::tray::status::Row {
                    label: "Sign-in to the MCP gateway".to_owned(),
                    state: "Needed".to_owned(),
                    sign: Sign::Needs,
                    attention: true,
                    note: None,
                    indent: false,
                },
            ],
            running: false,
            can_cancel: false,
            has_details: false,
            page: None,
        };
        assert_eq!(
            status_text(&view),
            "Claude Code needs a sign-in\nIt is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Archestra icon.\n\nTools: Connected\nPlugins: Needs a step\n    Install the plugin.\nSign-in to the MCP gateway: Needed"
        );
        // A dialog has no button for the Connect page: its address is a
        // line under the body.
        let page = View {
            page: Some("https://acme.example.com/connection".to_owned()),
            rows: Vec::new(),
            ..view
        };
        assert_eq!(
            status_text(&page),
            "Claude Code needs a sign-in\nIt is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Archestra icon.\nhttps://acme.example.com/connection"
        );
        // The approval: the code in the sentence, the address on its line.
        let approval = crate::tray::status::RunStatus::connect(
            Some(("claude-code", "Claude Code")),
            "Archestra",
        );
        let mut approval = approval;
        for line in [
            r#"{"event":"approval","state":"waiting","url":"https://a.example.com/approve","code":"ABCD-1234"}"#,
            r#"{"event":"line","level":"say","text":"archestra could not open the browser."}"#,
        ] {
            approval.apply(line);
        }
        assert_eq!(
            status_text(&approval.view()),
            "Approve in your browser\nThe browser did not open. Open the address below in it, check that the page shows the code ABCD-1234, then approve there.\nhttps://a.example.com/approve\n\nApproval in the browser: Waiting for you"
        );
    }

    #[test]
    fn the_autostart_entry_runs_the_tray_icon_with_no_terminal() {
        assert_eq!(
            autostart_entry(Path::new("/home/a b/.archestra/bin/archestra"), "Archestra")
                .expect("entry"),
            "[Desktop Entry]\n\
             Type=Application\n\
             Name=Archestra\n\
             Comment=The tray icon of Archestra\n\
             Exec=\"/home/a b/.archestra/bin/archestra\" tray --foreground\n\
             Terminal=false\n\
             NoDisplay=true\n\
             X-GNOME-Autostart-enabled=true\n"
        );
        assert_eq!(autostart_entry(Path::new("/a\nb"), "Archestra"), None);
    }

    /// A deployment with a name of its own: the desktops that list what
    /// starts at login show that name, in one line.
    #[test]
    fn the_autostart_entry_has_the_name_of_the_product() {
        let entry = autostart_entry(Path::new("/bin/archestra"), "Acme\nAI").expect("entry");
        assert!(entry.contains("\nName=Acme AI\n"), "{entry}");
        assert!(
            entry.contains("\nComment=The tray icon of Acme AI\n"),
            "{entry}"
        );
        assert!(!entry.contains("Archestra"), "{entry}");
    }
}
