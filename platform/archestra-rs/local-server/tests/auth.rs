//! Who the server answers: the page it opened, on its own address, signed in once.

#![cfg(unix)]

mod common;

use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{HOST, Local, ORIGIN, PORT, request, send};
use serde_json::json;

fn session(launch: &str) -> Request<Body> {
    request(
        "POST",
        "/api/local/session",
        None,
        Some(json!({"launch": launch})),
    )
}

#[tokio::test]
async fn a_launch_token_signs_in_once_and_api_calls_need_the_session() {
    let local = Local::new(Duration::ZERO);
    let router = local.app.router();

    let (status, _) = send(&router, request("GET", "/api/nocturne/runs", None, None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "no token");
    let (status, _) = send(
        &router,
        request("GET", "/api/nocturne/runs", Some("guess"), None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "a made-up token");

    let launch = local.app.launch_token().unwrap();
    let (status, _) = send(
        &router,
        request("GET", "/api/nocturne/runs", Some(&launch), None),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "a launch token is not a session"
    );
    let (status, body) = send(&router, session(&launch)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let token = body["token"].as_str().unwrap().to_owned();
    let (status, _) = send(&router, session(&launch)).await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "a launch token used again"
    );

    let (status, runs) = send(
        &router,
        request("GET", "/api/nocturne/runs", Some(&token), None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(runs, json!([]));
    // Another server's session is no session here.
    let other = local.restart(local_server::ModelAccess::fake(Default::default()));
    let (status, _) = send(
        &other.router(),
        request("GET", "/api/nocturne/runs", Some(&token), None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn another_host_or_origin_is_refused() {
    let local = Local::new(Duration::ZERO);
    let client = local.client().await;
    let router = &client.router;
    let token = client.token.as_str();
    let with = |method: &str, path: &str, host: Option<&str>, origin: Option<&str>| {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json");
        if let Some(host) = host {
            builder = builder.header("host", host);
        }
        if let Some(origin) = origin {
            builder = builder.header("origin", origin);
        }
        builder.body(Body::from("{}")).unwrap()
    };

    // A name rebound to 127.0.0.1 arrives with its own Host.
    for host in [
        None,
        Some("evil.example:4000"),
        Some("127.0.0.1:4001"),
        Some("127.0.0.1"),
    ] {
        let (status, _) = send(router, with("GET", "/api/nocturne/runs", host, None)).await;
        assert_eq!(status, StatusCode::MISDIRECTED_REQUEST, "{host:?}");
        let (status, _) = send(router, with("GET", "/", host, None)).await;
        assert_eq!(
            status,
            StatusCode::MISDIRECTED_REQUEST,
            "the page, from {host:?}"
        );
    }
    let (status, _) = send(
        router,
        with("GET", "/api/nocturne/runs", Some("localhost:4000"), None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A change from another page, or from no page, even with the session.
    for origin in [
        None,
        Some("http://evil.example"),
        Some("http://127.0.0.1:4001"),
        Some("null"),
    ] {
        let (status, _) = send(
            router,
            with("POST", "/api/nocturne/runs", Some(HOST), origin),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{origin:?}");
        let (status, _) = send(
            router,
            with("PUT", "/api/nocturne/settings", Some(HOST), origin),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{origin:?}");
    }
    let launch = local.app.launch_token().unwrap();
    let cross = Request::builder()
        .method("POST")
        .uri("/api/local/session")
        .header("host", HOST)
        .header("origin", "http://evil.example")
        .header("content-type", "application/json")
        .body(Body::from(json!({"launch": launch}).to_string()))
        .unwrap();
    assert_eq!(send(router, cross).await.0, StatusCode::FORBIDDEN);
    // The refused attempt did not spend the token.
    assert_eq!(send(router, session(&launch)).await.0, StatusCode::OK);

    // A preflight gets no CORS answer (`send` checks every answer for one).
    let preflight = with(
        "OPTIONS",
        "/api/nocturne/runs",
        Some(HOST),
        Some("http://evil.example"),
    );
    assert_eq!(send(router, preflight).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn only_the_program_mints_launch_tokens() {
    let local = Local::new(Duration::ZERO);
    let router = local.app.router();
    let info = local.app.info();
    let mint = |secret: &str, origin: Option<&str>| {
        let mut builder = Request::builder()
            .method("POST")
            .uri("/api/local/launch")
            .header("host", HOST)
            .header("authorization", format!("Bearer {secret}"));
        if let Some(origin) = origin {
            builder = builder.header("origin", origin);
        }
        builder.body(Body::empty()).unwrap()
    };
    assert_eq!(
        send(&router, mint("wrong", None)).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send(&router, mint(&info.mint, Some(ORIGIN))).await.0,
        StatusCode::FORBIDDEN,
        "from a page"
    );
    let (status, body) = send(&router, mint(&info.mint, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let launch = body["launch"].as_str().unwrap();
    assert_eq!(send(&router, session(launch)).await.0, StatusCode::OK);

    // server.json: the port and the mint secret, for its owner alone.
    use std::os::unix::fs::PermissionsExt;
    let path = local.data_dir.join("server.json");
    info.write(&path).unwrap();
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(local_server::ServerInfo::read(&path).unwrap(), info);
}

#[tokio::test]
async fn the_page_loads_without_a_session() {
    let local = Local::new(Duration::ZERO);
    let router = local.app.router();
    for path in ["/", "/nocturne/proposals", "/?launch=whatever"] {
        let (status, body) = send(&router, request("GET", path, None, None)).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        // Built without ARCHESTRA_LOCAL_UI_DIR, as the tests are: the page says so.
        assert!(body.as_str().unwrap().contains("were not built"), "{body}");
    }
}

#[tokio::test]
async fn a_bound_server_answers_on_127_0_0_1_only() {
    let local = Local::new(Duration::ZERO);
    let applier: std::sync::Arc<dyn local_server::Applier> = local.applier.clone();
    let clients: std::sync::Arc<dyn local_server::Clients> = local.agents.clone();
    let server = local_server::Server::bind(
        local_server::Options {
            data_dir: local.dir.path().join("other"),
            home: local.home.clone(),
            model: local_server::ModelAccess::fake(Default::default()),
            applier,
            clients,
            sessions: None,
        },
        None,
    )
    .await
    .unwrap();
    let addr = server.local_addr().unwrap();
    assert!(addr.ip().is_loopback());
    assert_ne!(addr.port(), 0);
    let url = server.app().launch_url().unwrap();
    assert!(
        url.starts_with(&format!("http://127.0.0.1:{}/?launch=", addr.port())),
        "{url}"
    );
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let serving = tokio::spawn(server.run(async move {
        stopped.await.ok();
    }));
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let ask = format!(
        "GET /api/nocturne/runs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        addr.port()
    );
    stream.write_all(ask.as_bytes()).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    stop.send(()).unwrap();
    serving.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_signed_in_page_gets_a_link_that_signs_in_one_browser_tab() {
    let local = Local::new(Duration::ZERO);
    let router = local.app.router();
    let (status, _) = send(
        &router,
        request("POST", "/api/local/browser-link", None, Some(json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "not signed in");

    let client = local.client().await;
    let (status, body) = client.post("/api/local/browser-link", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let url = body["url"].as_str().unwrap();
    let launch = url
        .strip_prefix(&format!("http://127.0.0.1:{PORT}/?launch="))
        .unwrap_or_else(|| panic!("{url}"));
    // The link's token signs in a tab of its own, once.
    let (status, _) = send(&router, session(launch)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(&router, session(launch)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // From another origin it is refused, as every change is.
    let mut from_elsewhere = request(
        "POST",
        "/api/local/browser-link",
        Some(&client.token),
        Some(json!({})),
    );
    from_elsewhere
        .headers_mut()
        .insert("origin", "http://evil.example".parse().unwrap());
    let (status, _) = send(&router, from_elsewhere).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
