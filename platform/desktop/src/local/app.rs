//! `archestra app`: the local app in a window of its own on macOS, titled
//! "Archestra", and in the browser elsewhere.
//!
//! The window is a process of its own: the tray icon's AppKit loop has the
//! main thread of the tray, and the window's loop needs the main thread
//! too. It loads the server that runs already, the tray's or `archestra
//! nocturne serve`'s: it reads `~/.archestra/local/server.json`, asks that
//! server for a new launch token with the mint secret, and opens
//! `http://127.0.0.1:<port>/?launch=…`. No token is ever on a command line
//! or in the environment of a process.
//!
//! One window per user: the window holds `~/.archestra/local/app.lock`
//! (an exclusive `flock`) with its process id in it. A second `archestra
//! app` finds the lock held, sends that process SIGUSR1, which brings its
//! window to the front, and ends.
//!
//! The window closes when its server stops: `server.json` goes, or names
//! another server.

use std::fs::File;
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use local_server::{LAUNCH_PATH, ServerInfo};

use super::LocalError;

/// How long the server may take to answer for a launch token.
const ANSWER_LIMIT: Duration = Duration::from_secs(5);

/// Why the app did not open.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum AppError {
    #[error(
        "The Archestra app is not running on this computer. Start it from the Archestra tray icon, or with `archestra nocturne serve`."
    )]
    NotRunning,
    #[error("cannot read {path}: {reason}")]
    Unreadable { path: String, reason: String },
    #[error(
        "The Archestra app does not answer on port {0}. Start it again from the Archestra tray icon, or with `archestra nocturne serve`."
    )]
    NotAnswering(u16),
    #[error(
        "The Archestra app on port {port} did not make a link ({status}). Start it again from the Archestra tray icon, or with `archestra nocturne serve`."
    )]
    Refused { port: u16, status: u16 },
    #[error("Neither the window nor the browser opened. Open this link by hand, once:\n{0}")]
    NoBrowser(String),
}

/// `archestra app`.
pub(crate) fn run() -> Result<ExitCode, LocalError> {
    let home = std::env::home_dir().ok_or(LocalError::NoHome)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .thread_name("local-window")
        .enable_all()
        .build()?;
    #[cfg(target_os = "macos")]
    let lock = match take_window(&home)? {
        Window::Ours(file) => file,
        Window::Open(pid) => {
            if let Some(pid) = pid {
                focus(pid);
            }
            println!("The Archestra window is open already: it comes to the front.");
            return Ok(ExitCode::SUCCESS);
        }
    };
    let (url, info) = runtime
        .block_on(launch_url(&home))
        .map_err(|error| LocalError::App(error.to_string()))?;
    #[cfg(target_os = "macos")]
    {
        // The handler of SIGUSR1 is in place before the process id is in
        // the lock: an earlier signal would end this process.
        let focus_requests = focus_requests(&runtime)?;
        claim(&lock)?;
        let server_file = crate::layout::local_server_path(&home);
        show(
            &url,
            |url| {
                super::window::open(super::window::Shown {
                    url,
                    info: &info,
                    server_file: &server_file,
                    focus_requests,
                })
                .map(|never| match never {})
            },
            crate::bridge::open_url::open_url,
        )
        .map_err(|error| LocalError::App(error.to_string()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = info;
        show(
            &url,
            |_| Err(String::new()),
            crate::bridge::open_url::open_url,
        )
        .map_err(|error| LocalError::App(error.to_string()))
    }
}

/// A new launch link of the server that `server.json` names.
pub(crate) async fn launch_url(home: &Path) -> Result<(String, ServerInfo), AppError> {
    let path = crate::layout::local_server_path(home);
    let info = match ServerInfo::read(&path) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppError::NotRunning);
        }
        Err(error) => {
            return Err(AppError::Unreadable {
                path: path.display().to_string(),
                reason: error.to_string(),
            });
        }
    };
    let port = info.port;
    // The server is on this computer: no proxy. No Origin header: the
    // server takes a launch request only without one.
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(ANSWER_LIMIT)
        .build()
        .map_err(|_| AppError::NotAnswering(port))?;
    let response = client
        .post(format!("http://127.0.0.1:{port}{LAUNCH_PATH}"))
        .bearer_auth(&info.mint)
        .send()
        .await
        .map_err(|_| AppError::NotAnswering(port))?;
    let status = response.status();
    if !status.is_success() {
        return Err(AppError::Refused {
            port,
            status: status.as_u16(),
        });
    }
    #[derive(serde::Deserialize)]
    struct Launch {
        launch: String,
    }
    let body = response
        .bytes()
        .await
        .map_err(|_| AppError::NotAnswering(port))?;
    let refused = || AppError::Refused {
        port,
        status: status.as_u16(),
    };
    let launch: Launch = serde_json::from_slice(&body).map_err(|_| refused())?;
    // Hex, as the server makes them: nothing else goes into the address.
    if launch.launch.is_empty() || !launch.launch.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(refused());
    }
    Ok((
        format!("http://127.0.0.1:{port}/?launch={}", launch.launch),
        info,
    ))
}

/// What the window does with an address the page goes to.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Navigation {
    /// The server's own page: the window shows it.
    Stay,
    /// Another site, or a mail link: the default browser (or mail app)
    /// opens it, the window stays where it is.
    System,
    /// Anything else (`file:`, `data:`, `javascript:`, …): nothing opens.
    Refuse,
}

/// The rule of the window: it never leaves its server's origin,
/// `http://127.0.0.1:<port>`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn navigation(url: &str, port: u16) -> Navigation {
    let own = format!("http://127.0.0.1:{port}");
    if let Some(rest) = url.strip_prefix(own.as_str())
        && (rest.is_empty() || rest.starts_with(['/', '?', '#']))
    {
        return Navigation::Stay;
    }
    // An empty frame loads nothing.
    if url == "about:blank" || url == "about:srcdoc" {
        return Navigation::Stay;
    }
    let scheme = url
        .split_once(':')
        .map(|(scheme, _)| scheme.to_ascii_lowercase());
    match scheme.as_deref() {
        Some("http" | "https" | "mailto") => Navigation::System,
        _ => Navigation::Refuse,
    }
}

/// Opens `url` in the window; where the window cannot start, in the
/// browser, with the reason in the log. `window` returns only when the
/// window did not start: an open window ends the process when it closes.
pub(crate) fn show(
    url: &str,
    window: impl FnOnce(&str) -> Result<(), String>,
    browser: impl FnOnce(&str) -> bool,
) -> Result<ExitCode, AppError> {
    if let Err(reason) = window(url) {
        if !reason.is_empty() {
            tracing::warn!(%reason, "the window of the Archestra app did not open: the browser opens it");
        }
        if !browser(url) {
            return Err(AppError::NoBrowser(url.to_owned()));
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// The lock of the window.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug)]
pub(crate) enum Window {
    /// This process holds it: its window is the one.
    Ours(File),
    /// Another process holds it; its process id, once it wrote it.
    Open(Option<i32>),
}

/// Takes the lock of the window, or says which process has it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn take_window(home: &Path) -> std::io::Result<Window> {
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;

    let path = crate::layout::local_app_lock_path(home);
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    // Not truncated: another process's id stays until this one has the lock.
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)?;
    // SAFETY: flock on the descriptor of a file that this function owns.
    let locked = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0;
    if locked {
        return Ok(Window::Ours(file));
    }
    let error = std::io::Error::last_os_error();
    if error.kind() != std::io::ErrorKind::WouldBlock {
        return Err(error);
    }
    // The other process writes its id right after it takes the lock.
    for _ in 0..20 {
        let mut text = String::new();
        file.read_to_string(&mut text)?;
        if let Ok(pid) = text.trim().parse::<i32>() {
            return Ok(Window::Open(Some(pid)));
        }
        std::thread::sleep(Duration::from_millis(50));
        use std::io::Seek;
        file.rewind()?;
    }
    Ok(Window::Open(None))
}

/// Writes this process's id into the lock it holds.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn claim(mut lock: &File) -> std::io::Result<()> {
    use std::io::{Seek, Write};
    lock.set_len(0)?;
    lock.rewind()?;
    write!(lock, "{}", std::process::id())?;
    lock.flush()
}

/// Asks the window of process `pid` to come to the front.
#[cfg(target_os = "macos")]
fn focus(pid: i32) {
    let Some(pid) = rustix::process::Pid::from_raw(pid) else {
        return;
    };
    if let Err(error) = rustix::process::kill_process(pid, rustix::process::Signal::USR1) {
        tracing::warn!(%error, "cannot bring the open Archestra window to the front");
    }
}

/// SIGUSR1 to this process, as a request to bring the window to the front.
#[cfg(target_os = "macos")]
fn focus_requests(
    runtime: &tokio::runtime::Runtime,
) -> std::io::Result<std::sync::mpsc::Receiver<()>> {
    use tokio::signal::unix::{SignalKind, signal};

    let _entered = runtime.enter();
    let mut signals = signal(SignalKind::user_defined1())?;
    let (sender, requests) = std::sync::mpsc::channel();
    runtime.spawn(async move {
        while signals.recv().await.is_some() {
            if sender.send(()).is_err() {
                break;
            }
        }
    });
    Ok(requests)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;

    use super::*;

    fn write_server_file(home: &Path, port: u16) {
        let path = crate::layout::local_server_path(home);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        ServerInfo {
            port,
            mint: "ab12".to_owned(),
        }
        .write(&path)
        .unwrap();
    }

    /// A server on 127.0.0.1 that answers the launch route with `answer`,
    /// and keeps the headers it got.
    async fn serve_launch(answer: (StatusCode, &'static str)) -> (u16, Arc<Mutex<Vec<HeaderMap>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let kept = Arc::clone(&seen);
        let router = Router::new().route(
            LAUNCH_PATH,
            post(move |headers: HeaderMap| {
                kept.lock().unwrap().push(headers);
                async move { answer }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, router).await });
        (port, seen)
    }

    #[tokio::test]
    async fn no_server_file_says_the_app_is_not_running() {
        let home = tempfile::tempdir().unwrap();
        let error = launch_url(home.path()).await.unwrap_err();
        assert_eq!(error, AppError::NotRunning);
        assert!(error.to_string().contains("archestra nocturne serve"));
    }

    #[tokio::test]
    async fn a_server_that_does_not_answer_is_named_by_its_port() {
        let home = tempfile::tempdir().unwrap();
        // A port that was free a moment ago, and is closed now.
        let port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        write_server_file(home.path(), port);
        assert_eq!(
            launch_url(home.path()).await.unwrap_err(),
            AppError::NotAnswering(port)
        );
    }

    #[tokio::test]
    async fn the_launch_link_is_asked_with_the_mint_secret_and_no_origin() {
        let home = tempfile::tempdir().unwrap();
        let (port, seen) = serve_launch((StatusCode::OK, r#"{"launch":"0a1b2c"}"#)).await;
        write_server_file(home.path(), port);
        let (url, info) = launch_url(home.path()).await.unwrap();
        assert_eq!(url, format!("http://127.0.0.1:{port}/?launch=0a1b2c"));
        assert_eq!(info.port, port);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0]["authorization"], "Bearer ab12");
        assert!(!seen[0].contains_key("origin"));
    }

    #[tokio::test]
    async fn a_refused_or_odd_answer_opens_nothing() {
        for answer in [
            (StatusCode::FORBIDDEN, r#"{"error":"no"}"#),
            (StatusCode::OK, r#"{"launch":"x&y=1"}"#),
            (StatusCode::OK, "not json"),
        ] {
            let home = tempfile::tempdir().unwrap();
            let (port, _) = serve_launch(answer).await;
            write_server_file(home.path(), port);
            assert!(matches!(
                launch_url(home.path()).await.unwrap_err(),
                AppError::Refused { port: p, .. } if p == port
            ));
        }
    }

    #[test]
    fn the_window_stays_on_its_own_origin() {
        let port = 4000;
        for url in [
            "http://127.0.0.1:4000",
            "http://127.0.0.1:4000/",
            "http://127.0.0.1:4000/nocturne?tab=settings",
            "http://127.0.0.1:4000/?launch=ab",
            "http://127.0.0.1:4000#top",
            "about:blank",
        ] {
            assert_eq!(navigation(url, port), Navigation::Stay, "{url}");
        }
        for url in [
            "https://github.com/archestra-ai/archestra/pull/1",
            "http://127.0.0.1:4001/",
            "http://127.0.0.1:40001/",
            "http://127.0.0.1:4000@evil.example/",
            "http://127.0.0.1:4000.evil.example/",
            "http://localhost:4000/",
            "https://127.0.0.1:4000/",
            "HTTPS://example.com/",
            "mailto:someone@example.com",
        ] {
            assert_eq!(navigation(url, port), Navigation::System, "{url}");
        }
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "blob:http://127.0.0.1:4000/1",
            "archestra://open",
            "",
        ] {
            assert_eq!(navigation(url, port), Navigation::Refuse, "{url}");
        }
    }

    #[test]
    fn a_window_that_does_not_start_hands_the_link_to_the_browser() {
        let opened = Mutex::new(None);
        let shown = show(
            "http://127.0.0.1:4000/?launch=ab",
            |_| Err("no WebKit".to_owned()),
            |url| {
                *opened.lock().unwrap() = Some(url.to_owned());
                true
            },
        );
        assert!(shown.is_ok());
        assert_eq!(
            opened.lock().unwrap().as_deref(),
            Some("http://127.0.0.1:4000/?launch=ab")
        );

        let shown = show(
            "http://127.0.0.1:4000/?launch=cd",
            |_| Err("no".to_owned()),
            |_| false,
        );
        assert_eq!(
            shown.unwrap_err(),
            AppError::NoBrowser("http://127.0.0.1:4000/?launch=cd".to_owned())
        );

        let shown = show(
            "http://127.0.0.1:4000/?launch=ef",
            |_| Ok(()),
            |_| panic!("the window opened: no browser"),
        );
        assert!(shown.is_ok());
    }

    #[test]
    fn one_window_per_user() {
        let home = tempfile::tempdir().unwrap();
        let Window::Ours(first) = take_window(home.path()).unwrap() else {
            panic!("the first window gets the lock");
        };
        claim(&first).unwrap();
        match take_window(home.path()).unwrap() {
            Window::Open(pid) => assert_eq!(pid, Some(std::process::id() as i32)),
            Window::Ours(_) => panic!("a second window got the lock"),
        }
        drop(first);
        // The tests share one process: a child that another test starts
        // at this moment holds the lock's descriptor until it execs, so the
        // lock can stay taken for a moment after it is let go.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match take_window(home.path()).unwrap() {
                Window::Ours(_) => break,
                Window::Open(_) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Window::Open(pid) => panic!("the lock stayed taken after it was let go: {pid:?}"),
            }
        }
    }
}
