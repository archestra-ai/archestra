//! The objects of the tray icon on the session bus: the StatusNotifierItem
//! (`org.kde.StatusNotifierItem`) with the pixmaps of the icon, and its menu
//! (`com.canonical.dbusmenu`), which the desktop draws from the tree of
//! [`freedesktop::layout`].

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use zbus::object_server::SignalEmitter;
use zbus::{OwnedObjectPath, OwnedVariant, Str, Structure, Variant};

use super::super::freedesktop::{self, Node, Property, ROOT};
use super::{Event, Shared};

/// Where the item and its menu are.
pub(super) const ITEM_PATH: &str = "/StatusNotifierItem";
pub(super) const MENU_PATH: &str = "/MenuBar";

/// Images of an icon: width, height, ARGB in network byte order.
type Pixmaps = Vec<(i32, i32, Vec<u8>)>;
/// One item of the menu with its children: `(ia{sv}av)`.
pub(super) type Layout = (i32, HashMap<String, OwnedVariant>, Vec<OwnedVariant>);

/// How long after a reading of the layout its unread submenus are named:
/// the reply goes first.
const AFTER_READING: Duration = Duration::from_millis(50);

/// A new tree of the menu: its revision, and what changed in the items that
/// the desktop knows already.
pub(super) struct Update {
    pub(super) revision: u32,
    pub(super) changes: freedesktop::Changes,
}

/// Tells the desktop about a new tree: first the items that changed, which
/// a desktop that keeps its items needs, then each submenu whose items
/// changed.
pub(super) async fn announce(emitter: &SignalEmitter<'_>, update: Update) {
    let freedesktop::Changes {
        changed,
        lost,
        parents,
    } = update.changes;
    if !changed.is_empty() || !lost.is_empty() {
        let changed = changed
            .into_iter()
            .map(|(id, properties)| {
                let properties = properties
                    .into_iter()
                    .map(|(name, value)| (name.to_owned(), variant(value)))
                    .collect();
                (id, properties)
            })
            .collect();
        let lost = lost
            .into_iter()
            .map(|(id, names)| (id, names.into_iter().map(str::to_owned).collect()))
            .collect();
        if let Err(error) = Menu::items_properties_updated(emitter, changed, lost).await {
            tracing::warn!(%error, "the changed items were not announced");
        }
    }
    for parent in parents {
        if let Err(error) = Menu::layout_updated(emitter, update.revision, parent).await {
            tracing::warn!(%error, "the new menu was not announced");
        }
    }
}

/// The StatusNotifierItem.
pub(super) struct Item {
    pub(super) shared: Arc<Shared>,
}

#[zbus::interface(interface = "org.kde.StatusNotifierItem")]
impl Item {
    #[zbus(property)]
    fn category(&self) -> String {
        "ApplicationStatus".to_owned()
    }

    #[zbus(property)]
    fn id(&self) -> String {
        "archestra".to_owned()
    }

    #[zbus(property)]
    fn title(&self) -> String {
        super::super::model::PRODUCT.to_owned()
    }

    #[zbus(property)]
    fn status(&self) -> String {
        "Active".to_owned()
    }

    #[zbus(property)]
    fn window_id(&self) -> i32 {
        0
    }

    #[zbus(property)]
    fn icon_theme_path(&self) -> String {
        String::new()
    }

    #[zbus(property)]
    fn menu(&self) -> OwnedObjectPath {
        OwnedObjectPath::try_from(MENU_PATH).expect("a valid path")
    }

    /// A click shows the menu, as on Windows.
    #[zbus(property)]
    fn item_is_menu(&self) -> bool {
        true
    }

    /// No icon of the theme: the pixmaps.
    #[zbus(property)]
    fn icon_name(&self) -> String {
        String::new()
    }

    #[zbus(property)]
    fn icon_pixmap(&self) -> Pixmaps {
        self.shared
            .icon()
            .into_iter()
            .map(|image| (image.size, image.size, image.argb))
            .collect()
    }

    #[zbus(property)]
    fn overlay_icon_name(&self) -> String {
        String::new()
    }

    #[zbus(property)]
    fn overlay_icon_pixmap(&self) -> Pixmaps {
        Vec::new()
    }

    #[zbus(property)]
    fn attention_icon_name(&self) -> String {
        String::new()
    }

    #[zbus(property)]
    fn attention_icon_pixmap(&self) -> Pixmaps {
        Vec::new()
    }

    #[zbus(property)]
    fn attention_movie_name(&self) -> String {
        String::new()
    }

    /// The tooltip of Windows: its first line is the title, the rest the
    /// text under it.
    #[zbus(property)]
    fn tool_tip(&self) -> (String, Pixmaps, String, String) {
        let tooltip = self.shared.tooltip();
        let (title, text) = tooltip.split_once('\n').unwrap_or((&tooltip, ""));
        (String::new(), Vec::new(), title.to_owned(), text.to_owned())
    }

    fn context_menu(&self, _x: i32, _y: i32) {}

    fn activate(&self, _x: i32, _y: i32) {}

    fn secondary_activate(&self, _x: i32, _y: i32) {}

    fn scroll(&self, _delta: i32, _orientation: String) {}

    #[zbus(signal)]
    pub(super) async fn new_title(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;

    #[zbus(signal)]
    pub(super) async fn new_icon(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;

    #[zbus(signal)]
    pub(super) async fn new_tool_tip(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;

    #[zbus(signal)]
    pub(super) async fn new_status(emitter: &SignalEmitter<'_>, status: &str) -> zbus::Result<()>;
}

/// The menu of the item.
pub(super) struct Menu {
    pub(super) shared: Arc<Shared>,
}

#[zbus::interface(interface = "com.canonical.dbusmenu")]
impl Menu {
    /// The item `parent_id` with its children to `recursion_depth` levels
    /// (-1: all), with the properties named (none: all).
    ///
    /// A desktop that reads one level at a time (KDE Plasma) reads the items
    /// of a submenu only once it opens: it draws it empty first, and at the
    /// edge of the screen out of sight. It hears right after this reading
    /// that those submenus have items, and reads them before they open:
    /// once for each tree.
    fn get_layout(
        &self,
        parent_id: i32,
        recursion_depth: i32,
        property_names: Vec<String>,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<(u32, Layout)> {
        let mut menu = self.shared.menu();
        let node = menu
            .tree
            .find(parent_id)
            .ok_or_else(|| zbus::fdo::Error::InvalidArgs(format!("no item {parent_id}")))?;
        let reply = (
            menu.revision,
            layout_of(node, recursion_depth, &property_names),
        );
        let unread: Vec<i32> = freedesktop::unread_submenus(node, recursion_depth)
            .into_iter()
            .filter(|id| !menu.named.contains(id))
            .collect();
        if !unread.is_empty() {
            menu.named.extend(&unread);
            let (emitter, revision) = (emitter.to_owned(), menu.revision);
            tokio::spawn(async move {
                tokio::time::sleep(AFTER_READING).await;
                for id in unread {
                    if let Err(error) = Self::layout_updated(&emitter, revision, id).await {
                        tracing::debug!(%error, "a submenu was not named");
                    }
                }
            });
        }
        Ok(reply)
    }

    fn get_group_properties(
        &self,
        ids: Vec<i32>,
        property_names: Vec<String>,
    ) -> Vec<(i32, HashMap<String, OwnedVariant>)> {
        let menu = self.shared.menu();
        let mut nodes = Vec::new();
        if ids.is_empty() {
            every_node(&menu.tree, &mut nodes);
        } else {
            nodes.extend(ids.iter().filter_map(|id| menu.tree.find(*id)));
        }
        nodes
            .into_iter()
            .map(|node| (node.id, properties_of(node, &property_names)))
            .collect()
    }

    fn get_property(&self, id: i32, name: String) -> zbus::fdo::Result<OwnedVariant> {
        let menu = self.shared.menu();
        let node = menu
            .tree
            .find(id)
            .ok_or_else(|| zbus::fdo::Error::InvalidArgs(format!("no item {id}")))?;
        properties_of(node, std::slice::from_ref(&name))
            .remove(&name)
            .ok_or_else(|| zbus::fdo::Error::InvalidArgs(format!("no property {name}")))
    }

    fn event(&self, id: i32, event_id: String, _data: OwnedVariant, _timestamp: u32) {
        self.on_event(id, &event_id);
    }

    fn event_group(&self, events: Vec<(i32, String, OwnedVariant, u32)>) -> Vec<i32> {
        let mut unknown = Vec::new();
        for (id, event_id, _, _) in events {
            if self.shared.menu().tree.find(id).is_none() {
                unknown.push(id);
            }
            self.on_event(id, &event_id);
        }
        unknown
    }

    /// The menu (or a submenu) opens: it is built again from the state of
    /// the computer. `true`: it changed, and the desktop asks for it again.
    async fn about_to_show(
        &self,
        id: i32,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> bool {
        let _ = id;
        self.rebuild(&emitter).await
    }

    async fn about_to_show_group(
        &self,
        ids: Vec<i32>,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> (Vec<i32>, Vec<i32>) {
        let changed = self.rebuild(&emitter).await;
        let menu = self.shared.menu();
        let (known, unknown): (Vec<i32>, Vec<i32>) = ids
            .into_iter()
            .partition(|id| menu.tree.find(*id).is_some());
        (if changed { known } else { Vec::new() }, unknown)
    }

    #[zbus(property)]
    fn version(&self) -> u32 {
        3
    }

    #[zbus(property)]
    fn text_direction(&self) -> String {
        "ltr".to_owned()
    }

    #[zbus(property)]
    fn status(&self) -> String {
        "normal".to_owned()
    }

    #[zbus(property)]
    fn icon_theme_path(&self) -> Vec<String> {
        Vec::new()
    }

    #[zbus(signal)]
    pub(super) async fn items_properties_updated(
        emitter: &SignalEmitter<'_>,
        updated: Vec<(i32, HashMap<String, OwnedVariant>)>,
        removed: Vec<(i32, Vec<String>)>,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    pub(super) async fn layout_updated(
        emitter: &SignalEmitter<'_>,
        revision: u32,
        parent: i32,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    pub(super) async fn item_activation_requested(
        emitter: &SignalEmitter<'_>,
        id: i32,
        timestamp: u32,
    ) -> zbus::Result<()>;
}

impl Menu {
    /// A click runs the action of the item; the menu that opens is built
    /// again.
    fn on_event(&self, id: i32, event_id: &str) {
        match event_id {
            "clicked" => {
                let _ = self.shared.events.send(Event::Click(id));
            }
            // The open menu holds the start again after an update; a panel
            // that never says "closed" holds it a bounded time only.
            "opened" if id == ROOT => {
                self.shared.runs.menu_opened(true);
                self.shared.changed();
            }
            "closed" if id == ROOT => self.shared.runs.menu_opened(false),
            _ => {}
        }
    }

    async fn rebuild(&self, emitter: &SignalEmitter<'_>) -> bool {
        let shared = Arc::clone(&self.shared);
        let update = tokio::task::spawn_blocking(move || shared.rebuild_menu())
            .await
            .ok()
            .flatten();
        match update {
            Some(update) => {
                announce(emitter, update).await;
                true
            }
            None => false,
        }
    }
}

/// `node` and its children to `depth` levels (-1: all), as GetLayout gives
/// them.
pub(super) fn layout_of(node: &Node, depth: i32, names: &[String]) -> Layout {
    let children = if depth == 0 {
        Vec::new()
    } else {
        node.children
            .iter()
            .filter_map(|child| {
                OwnedVariant::try_from(Structure::from(layout_of(child, depth - 1, names))).ok()
            })
            .collect()
    };
    (node.id, properties_of(node, names), children)
}

/// The properties of `node` that are named (none: all).
fn properties_of(node: &Node, names: &[String]) -> HashMap<String, OwnedVariant> {
    node.properties()
        .into_iter()
        .filter(|(name, _)| names.is_empty() || names.iter().any(|wanted| wanted == name))
        .map(|(name, value)| (name.to_owned(), variant(value)))
        .collect()
}

fn variant(value: Property) -> OwnedVariant {
    match value {
        Property::Text(text) => OwnedVariant::from(Str::from(text)),
        Property::Flag(flag) => OwnedVariant::from(flag),
        Property::Number(number) => OwnedVariant::from(number),
        // An array of bytes (`ay`), as `icon-data` is.
        Property::Bytes(bytes) => OwnedVariant::try_from(Variant::from(bytes))
            .unwrap_or_else(|_| OwnedVariant::from(Str::from(""))),
    }
}

fn every_node<'n>(node: &'n Node, nodes: &mut Vec<&'n Node>) {
    nodes.push(node);
    for child in &node.children {
        every_node(child, nodes);
    }
}

/// The tree that the desktop has drawn last, and its revision.
pub(super) struct MenuState {
    pub(super) ids: freedesktop::Ids,
    pub(super) tree: Node,
    pub(super) revision: u32,
    /// The submenus named since this tree, after a reading that left out
    /// their items.
    pub(super) named: HashSet<i32>,
}
