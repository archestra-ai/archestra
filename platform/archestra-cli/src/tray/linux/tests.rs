//! The tray icon on a session bus of its own (`dbus-daemon`), with a
//! stand-in for the watcher of the panel: the item registers, its
//! properties and its menu are what the desktop reads, a click runs the
//! action of the model, and Quit ends it. The desktop itself is not here:
//! that is seen on the real desktops.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use zbus::{OwnedObjectPath, Variant};

use super::super::freedesktop::Node;
use super::super::model::{Icon, Sign};
use super::menu::Layout;
use super::*;
use crate::contexts::Contexts;

/// A `dbus-daemon` of this test, which activates no service: no real
/// notification server or panel answers on it.
struct PrivateBus {
    daemon: Child,
    address: String,
    _folder: tempfile::TempDir,
}

impl PrivateBus {
    fn start() -> Option<Self> {
        let program = ["/usr/bin/dbus-daemon", "/bin/dbus-daemon"]
            .into_iter()
            .find(|program| Path::new(program).is_file())?;
        let folder = tempfile::tempdir().expect("folder");
        let config = folder.path().join("bus.conf");
        std::fs::write(
            &config,
            format!(
                "<!DOCTYPE busconfig PUBLIC \"-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN\" \
                 \"http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd\">\n\
                 <busconfig><type>session</type><listen>unix:path={}</listen>\
                 <auth>EXTERNAL</auth><policy context=\"default\">\
                 <allow send_destination=\"*\" eavesdrop=\"true\"/><allow eavesdrop=\"true\"/>\
                 <allow own=\"*\"/></policy></busconfig>\n",
                folder.path().join("bus").display()
            ),
        )
        .expect("config");
        let mut daemon = Command::new(program)
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut address = String::new();
        BufReader::new(daemon.stdout.take()?)
            .read_line(&mut address)
            .ok()?;
        Some(Self {
            daemon,
            address: address.trim().to_owned(),
            _folder: folder,
        })
    }

    async fn connect(&self) -> Connection {
        zbus::connection::Builder::address(self.address.as_str())
            .build()
            .await
            .expect("connection")
    }
}

impl Drop for PrivateBus {
    fn drop(&mut self) {
        let _ = self.daemon.kill();
        let _ = self.daemon.wait();
    }
}

/// The watcher of a panel, as KDE Plasma and the AppIndicator extension of
/// GNOME have it: it notes the items that register.
struct Watcher {
    registered: Arc<Mutex<Vec<String>>>,
}

#[zbus::interface(interface = "org.kde.StatusNotifierWatcher")]
impl Watcher {
    fn register_status_notifier_item(&self, service: String) {
        lock(&self.registered).push(service);
    }

    fn register_status_notifier_host(&self, _service: String) {}

    #[zbus(property)]
    fn registered_status_notifier_items(&self) -> Vec<String> {
        lock(&self.registered).clone()
    }

    #[zbus(property)]
    fn is_status_notifier_host_registered(&self) -> bool {
        true
    }

    #[zbus(property)]
    fn protocol_version(&self) -> i32 {
        0
    }
}

/// An item of the menu as the desktop reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Drawn {
    id: i32,
    properties: BTreeMap<String, String>,
    children: Vec<Drawn>,
}

impl Drawn {
    fn of_node(node: &Node) -> Self {
        Self {
            id: node.id,
            properties: node
                .properties()
                .into_iter()
                .map(|(name, value)| {
                    let value = match value {
                        freedesktop::Property::Text(text) => text,
                        freedesktop::Property::Flag(flag) => flag.to_string(),
                        freedesktop::Property::Number(number) => number.to_string(),
                        freedesktop::Property::Bytes(bytes) => bytes_text(bytes),
                    };
                    (name.to_owned(), value)
                })
                .collect(),
            children: node.children.iter().map(Self::of_node).collect(),
        }
    }

    /// An item of the reply of GetLayout: `(ia{sv}av)` in a variant.
    fn of_variant(variant: &Variant<'_>) -> Self {
        let Variant::Structure(structure) = plain(variant) else {
            panic!("not an item: {variant:?}");
        };
        let fields = structure.fields();
        let (Variant::I32(id), Variant::Dict(properties), Variant::Array(children)) =
            (plain(&fields[0]), plain(&fields[1]), plain(&fields[2]))
        else {
            panic!("not an item: {structure:?}");
        };
        Self {
            id: *id,
            properties: properties
                .iter()
                .map(|(name, value)| (text(name), text(value)))
                .collect(),
            children: children.inner().iter().map(Self::of_variant).collect(),
        }
    }

    fn of_reply(root: &Layout) -> Self {
        Self {
            id: root.0,
            properties: root
                .1
                .iter()
                .map(|(name, value)| (name.clone(), text(value)))
                .collect(),
            children: root.2.iter().map(|child| Self::of_variant(child)).collect(),
        }
    }

    /// The tree as lines with no ids: an item keeps its id while the menu
    /// changes, so a fresh tree has other ids for the same items.
    fn lines(&self, indent: &str, lines: &mut Vec<String>) {
        lines.push(format!("{indent}{:?}", self.properties));
        for child in &self.children {
            child.lines(&format!("{indent}  "), lines);
        }
    }

    fn find(&self, wanted: &dyn Fn(&Self) -> bool) -> Option<&Self> {
        if wanted(self) {
            return Some(self);
        }
        self.children.iter().find_map(|child| child.find(wanted))
    }

    fn label(&self) -> &str {
        self.properties.get("label").map_or("", String::as_str)
    }
}

fn plain<'v>(variant: &'v Variant<'v>) -> &'v Variant<'v> {
    match variant {
        Variant::Variant(inner) => plain(inner),
        other => other,
    }
}

fn text(variant: &Variant<'_>) -> String {
    match plain(variant) {
        Variant::Str(text) => text.to_string(),
        Variant::Bool(flag) => flag.to_string(),
        Variant::I32(number) => number.to_string(),
        other => match bytes_of(other) {
            Some(bytes) => bytes_text(&bytes),
            None => format!("{other:?}"),
        },
    }
}

/// The bytes of an array of bytes (`ay`). `None`: another value.
fn bytes_of(variant: &Variant<'_>) -> Option<Vec<u8>> {
    let Variant::Array(array) = plain(variant) else {
        return None;
    };
    array
        .inner()
        .iter()
        .map(|byte| match plain(byte) {
            Variant::U8(byte) => Some(*byte),
            _ => None,
        })
        .collect()
}

/// The bytes of a file in a line of a tree: short, and other for others.
fn bytes_text(bytes: &[u8]) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};

    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{} bytes #{:016x}", bytes.len(), hasher.finish())
}

/// Waits until `ready` gives a value, for up to ten seconds.
async fn until<T>(what: &str, mut ready: impl AsyncFnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(value) = ready().await {
            return value;
        }
        assert!(Instant::now() < deadline, "no {what} in time");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn layout(conn: &Connection, item: &str) -> Drawn {
    let reply = conn
        .call_method(
            Some(item),
            MENU_PATH,
            Some("com.canonical.dbusmenu"),
            "GetLayout",
            &(0i32, -1i32, Vec::<String>::new()),
        )
        .await
        .expect("GetLayout");
    assert_eq!(
        reply.body().signature().to_string_no_parens(),
        "u(ia{sv}av)"
    );
    let (_, root): (u32, Layout) = reply.body().deserialize().expect("the layout");
    Drawn::of_reply(&root)
}

async fn property(conn: &Connection, item: &str, name: &str) -> OwnedVariant {
    conn.call_method(
        Some(item),
        ITEM_PATH,
        Some("org.freedesktop.DBus.Properties"),
        "Get",
        &("org.kde.StatusNotifierItem", name),
    )
    .await
    .expect("Get")
    .body()
    .deserialize()
    .expect("a value")
}

async fn click(conn: &Connection, item: &str, id: i32) {
    conn.call_method(
        Some(item),
        MENU_PATH,
        Some("com.canonical.dbusmenu"),
        "Event",
        &(id, "clicked", OwnedVariant::from(0i32), 0u32),
    )
    .await
    .expect("Event");
}

#[test]
fn on_a_session_bus_the_item_registers_and_draws_the_menu_of_the_model() {
    let Some(bus) = PrivateBus::start() else {
        eprintln!("no dbus-daemon on this computer: the test of the session bus is skipped");
        return;
    };
    // An Archestra that does not answer, so the check ends at once.
    let unreachable = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base_url = format!("http://{}", unreachable.local_addr().expect("address"));
    std::thread::spawn(move || {
        for stream in unreachable.incoming() {
            drop(stream);
        }
    });
    let home = tempfile::tempdir().expect("home");
    let mut contexts = Contexts::empty();
    let acme = contexts.add(&base_url, Some("acme"));
    contexts.add("https://staging.example.com", Some("staging"));
    contexts.by_id_mut(&acme).expect("acme").app_name = Some("Acme AI".to_owned());
    contexts.current = Some(acme);
    contexts::save(home.path(), &contexts).expect("contexts");
    // Claude Code is on this computer: the clients list only the apps that
    // are.
    let claude = home.path().join(".local/bin/claude");
    std::fs::create_dir_all(claude.parent().expect("a folder")).expect("folder");
    std::fs::write(&claude, "").expect("claude");

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("runtime");
    let registered = Arc::new(Mutex::new(Vec::new()));
    let watcher = runtime.block_on(async {
        let conn = bus.connect().await;
        assert!(!tray_host(&conn).await.expect("ask"), "no watcher yet");
        conn.object_server()
            .at(
                WATCHER_PATH,
                Watcher {
                    registered: Arc::clone(&registered),
                },
            )
            .await
            .expect("serve");
        conn.request_name(WATCHER).await.expect("name");
        assert!(tray_host(&conn).await.expect("ask"));
        conn
    });

    let tray_home = home.path().to_owned();
    let tray_bus = bus.address.clone();
    let tray = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("runtime");
        runtime.block_on(async {
            let conn = zbus::connection::Builder::address(tray_bus.as_str())
                .build()
                .await
                .expect("connection");
            let login = AutostartEntry::new(&tray_home, tray_home.join(".archestra/bin/archestra"));
            let listener = Listener::bind(&tray_home).expect("listener");
            serve(&tray_home, TrayArgs::default(), login, listener, conn, true).await
        })
    });

    // The menu of the model for this computer once the check ended.
    let env = Environment::of_this_process(home.path());
    let check = snapshot::check(home.path(), &base_url);
    let state = snapshot::read(&Sources {
        env: &env,
        runner: &SystemRunner,
        bridge: &OsBridge,
        runs: &Runs::default(),
        check: Some(&check),
        asked: &[],
        at_login: false,
        upload: false,
        // The tray icon of the test draws the pictures.
        signs: true,
    });
    let expected = Drawn::of_node(&freedesktop::layout(
        &model::menu(&state),
        &mut Ids::default(),
    ));

    let name = format!("org.kde.StatusNotifierItem-{}-1", std::process::id());
    runtime.block_on(async {
        let conn = &watcher;
        until("registration", async || {
            lock(&registered).contains(&name).then_some(())
        })
        .await;

        // The properties that a panel reads.
        let menu: OwnedObjectPath = property(conn, &name, "Menu")
            .await
            .try_into()
            .expect("a path");
        assert_eq!(menu.as_str(), MENU_PATH);
        assert!(bool::try_from(property(conn, &name, "ItemIsMenu").await).expect("a flag"));
        assert_eq!(
            String::try_from(property(conn, &name, "Title").await).expect("a text"),
            "Acme AI"
        );
        let pixmaps = property(conn, &name, "IconPixmap").await;
        let Variant::Array(pixmaps) = plain(&pixmaps) else {
            panic!("not pixmaps: {pixmaps:?}");
        };
        let sizes: Vec<i32> = pixmaps
            .inner()
            .iter()
            .map(|image| {
                let Variant::Structure(image) = plain(image) else {
                    panic!("not an image");
                };
                let (Variant::I32(width), Variant::I32(height), Variant::Array(argb)) = (
                    plain(&image.fields()[0]),
                    plain(&image.fields()[1]),
                    plain(&image.fields()[2]),
                ) else {
                    panic!("not an image");
                };
                assert_eq!(width, height);
                assert_eq!(argb.len(), (width * height * 4) as usize);
                *width
            })
            .collect();
        assert_eq!(sizes, [16, 20, 22, 24, 32, 40, 44, 48, 64, 96, 128]);

        // The check of the current Archestra ends: the first line says so
        // with its sign, and then the menu is the menu of the model for
        // this computer.
        let sign_of = |sign: Sign| {
            bytes_text(freedesktop::menu_icon(Icon::sign(sign)).expect("the picture of a sign"))
        };
        let no_answer = sign_of(Sign::Failed);
        let drawn = until("the end of the check", async || {
            let drawn = layout(conn, &name).await;
            drawn
                .find(&|item| {
                    item.label() == "Can't reach acme"
                        && item.properties.get("icon-data") == Some(&no_answer)
                })
                .is_some()
                .then_some(drawn)
        })
        .await;
        let (mut seen, mut wanted) = (Vec::new(), Vec::new());
        drawn.lines("", &mut seen);
        expected.lines("", &mut wanted);
        assert_eq!(seen, wanted);
        // Each other host is a line of its own, with the sign of its state
        // before its name: a click switches to it, so it opens no submenu.
        let staging = drawn
            .find(&|item| item.label() == "staging")
            .expect("staging");
        assert!(!staging.properties.contains_key("children-display"));
        assert_eq!(staging.properties["icon-data"], sign_of(Sign::Off));
        // The line of an app has its logo with the sign of its state, a
        // PNG file in an array of bytes; a line with no state has none.
        let app = drawn
            .find(&|item| item.label() == "Claude Code")
            .expect("the line of Claude Code");
        let logo: OwnedVariant = conn
            .call_method(
                Some(name.as_str()),
                MENU_PATH,
                Some("com.canonical.dbusmenu"),
                "GetProperty",
                &(app.id, "icon-data"),
            )
            .await
            .expect("GetProperty")
            .body()
            .deserialize()
            .expect("a value");
        let logo = bytes_of(&logo).expect("an array of bytes");
        assert!(logo.starts_with(b"\x89PNG\r\n\x1a\n"));
        // On this computer and not connected.
        let picture = freedesktop::menu_icon(Icon {
            sign: Some(Sign::Off),
            ..Icon::app("claude-code")
        });
        assert_eq!(picture, Some(logo.as_slice()));
        assert_eq!(app.properties["icon-data"], bytes_text(&logo));
        let quit = drawn.find(&|item| item.label() == "Quit").expect("Quit");
        assert!(!quit.properties.contains_key("icon-data"));

        // The tooltip follows the check.
        until("the tooltip", async || {
            let tooltip = property(conn, &name, "ToolTip").await;
            let Variant::Structure(tooltip) = plain(&tooltip) else {
                panic!("not a tooltip");
            };
            let fields = tooltip.fields();
            (text(&fields[2]) == "Acme AI" && text(&fields[3]) == "Can't reach acme").then_some(())
        })
        .await;

        // And the badge of the icon: the red dot of an Archestra that does
        // not answer, in the lower right corner of each image.
        until("the badge", async || {
            let pixmaps = property(conn, &name, "IconPixmap").await;
            let Variant::Array(pixmaps) = plain(&pixmaps) else {
                panic!("not pixmaps: {pixmaps:?}");
            };
            let Variant::Structure(image) = plain(&pixmaps.inner()[0]) else {
                panic!("not an image");
            };
            let Variant::Array(argb) = plain(&image.fields()[2]) else {
                panic!("not pixels");
            };
            let bytes: Vec<u8> = argb
                .inner()
                .iter()
                .map(|byte| match plain(byte) {
                    Variant::U8(byte) => *byte,
                    other => panic!("not a byte: {other:?}"),
                })
                .collect();
            // 16 pixels: beside the mark, in the row of the middle of the dot.
            let at = (12 * 16 + 10) * 4;
            (bytes[at..at + 4] == [0xff, 0xe5, 0x48, 0x4d]).then_some(())
        })
        .await;

        // A click on the start at login writes the entry, and the menu
        // shows the check mark.
        let at_login = drawn
            .children
            .iter()
            .find(|item| item.label() == "Start at login")
            .expect("the start at login")
            .id;
        let rule = MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface("com.canonical.dbusmenu")
            .member("ItemsPropertiesUpdated")
            .build()
            .expect("the rule");
        let mut updates = MessageStream::for_match_rule(rule, conn, None)
            .await
            .expect("the signals of the menu");
        click(conn, &name, at_login).await;
        let entry = home.path().join(".config/autostart/archestra-tray.desktop");
        until("the entry", async || entry.is_file().then_some(())).await;
        until("the check mark", async || {
            let drawn = layout(conn, &name).await;
            let item = drawn.find(&|item| item.id == at_login)?;
            (item.properties.get("toggle-state").map(String::as_str) == Some("1")).then_some(())
        })
        .await;
        // A desktop that keeps the items it drew (GNOME's AppIndicator
        // extension) hears of the check mark apart from the layout.
        type Changes = (
            Vec<(i32, std::collections::HashMap<String, OwnedVariant>)>,
            Vec<(i32, Vec<String>)>,
        );
        let heard = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let message = std::future::poll_fn(|cx| Pin::new(&mut updates).poll_next(cx))
                    .await
                    .expect("a signal")
                    .expect("a message");
                let (changed, _): Changes = message.body().deserialize().expect("the changes");
                if changed.iter().any(|(id, properties)| {
                    *id == at_login
                        && properties
                            .get("toggle-state")
                            .is_some_and(|value| text(value) == "1")
                }) {
                    break;
                }
            }
        })
        .await;
        assert!(
            heard.is_ok(),
            "no ItemsPropertiesUpdated with the check mark"
        );

        // A desktop that reads one level (KDE Plasma) hears right after
        // which submenus have items it did not read; once.
        let rule = MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface("com.canonical.dbusmenu")
            .member("LayoutUpdated")
            .build()
            .expect("the rule");
        let mut named = MessageStream::for_match_rule(rule, conn, None)
            .await
            .expect("the signals of the menu");
        let one_level = async || {
            conn.call_method(
                Some(name.as_str()),
                MENU_PATH,
                Some("com.canonical.dbusmenu"),
                "GetLayout",
                &(0i32, 1i32, Vec::<String>::new()),
            )
            .await
            .expect("GetLayout of one level");
        };
        one_level().await;
        let submenus: Vec<i32> = drawn
            .children
            .iter()
            .filter(|item| {
                item.properties.get("children-display").map(String::as_str) == Some("submenu")
            })
            .map(|item| item.id)
            .collect();
        assert!(!submenus.is_empty());
        let mut heard = Vec::new();
        while heard.len() < submenus.len() {
            let message = tokio::time::timeout(
                Duration::from_secs(10),
                std::future::poll_fn(|cx| Pin::new(&mut named).poll_next(cx)),
            )
            .await
            .expect("the submenus in time")
            .expect("a signal")
            .expect("a message");
            let (_, parent): (u32, i32) = message.body().deserialize().expect("LayoutUpdated");
            heard.push(parent);
        }
        assert_eq!(heard, submenus);
        one_level().await;
        let again = tokio::time::timeout(
            Duration::from_millis(500),
            std::future::poll_fn(|cx| Pin::new(&mut named).poll_next(cx)),
        )
        .await;
        assert!(again.is_err(), "the submenus were named twice");

        // Quit: the item leaves the bus.
        let quit = drawn
            .children
            .iter()
            .find(|item| item.label() == "Quit")
            .expect("Quit")
            .id;
        click(conn, &name, quit).await;
    });
    tray.join().expect("the tray icon").expect("it ended well");
    runtime.block_on(async {
        let owned: bool = watcher
            .call_method(
                Some(BUS),
                BUS_PATH,
                Some(BUS),
                "NameHasOwner",
                &(name.as_str(),),
            )
            .await
            .expect("ask")
            .body()
            .deserialize()
            .expect("an answer");
        assert!(!owned, "the item is gone");
    });
}
