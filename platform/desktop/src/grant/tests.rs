use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{Value, json};

use super::*;

/// A deployment with the routes of the grant. The refresh token rotates,
/// and one that was used is refused, as the deployment's.
#[derive(Default)]
pub(crate) struct Fake {
    refresh_token: String,
    refreshes: u32,
    issued: Vec<String>,
    /// The body of each `/grant`.
    grants: Vec<Value>,
    /// The scope and resource of each exchange.
    exchanges: Vec<(String, Option<String>)>,
    revoked: Vec<String>,
    /// The body of each device registration.
    pub(crate) devices: Vec<Value>,
    /// Every refresh is refused, as after a revoke.
    revoked_grant: bool,
    /// The revoke route answers 503, and revokes nothing.
    revoke_down: bool,
    /// A proxy before the revoke route answers 403.
    revoke_forbidden: bool,
    /// The manifest says that the device takes the grant's tokens
    /// (`grantDevice`). Else the deployment has no manifest.
    grant_device: bool,
}

pub(crate) type Shared = Arc<Mutex<Fake>>;

fn serve() -> (String, Shared) {
    let shared: Shared = Arc::new(Mutex::new(Fake {
        refresh_token: "cli_rt_1".to_owned(),
        ..Fake::default()
    }));
    let state = shared.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let app = Router::new()
                .route("/api/client-connections/grant", post(grant))
                .route("/api/client-connections/whoami", post(whoami_route))
                .route("/api/auth/oauth2/token", post(token))
                .route("/api/auth/oauth2/revoke", post(revoke))
                .route("/api/desktop-devices/grant", post(device))
                .route(
                    "/api/archestra-cli/connect-manifest",
                    axum::routing::get(manifest),
                )
                .with_state(state);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            sender.send(listener.local_addr().unwrap()).unwrap();
            axum::serve(listener, app).await.unwrap();
        });
    });
    (format!("http://{}", receiver.recv().unwrap()), shared)
}

async fn device(State(fake): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let mut fake = fake.lock().unwrap();
    let without_key = body["withoutKey"] == json!(true);
    fake.devices.push(body);
    let mut answer = json!({ "tunnelId": "tunnel_0123456789abcdef0123456789abcdef" });
    if !without_key {
        answer["deviceKey"] = json!(format!("archestra_dev_{}", fake.devices.len()));
    }
    Json(answer)
}

async fn manifest(State(fake): State<Shared>) -> axum::response::Response {
    use axum::response::IntoResponse;
    if !fake.lock().unwrap().grant_device {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(json!({
        "format": 1,
        "appName": "Archestra",
        "minProgramVersion": "0.0.1",
        "cliGrant": true,
        "grantDevice": true,
    }))
    .into_response()
}

fn account() -> Value {
    json!({ "email": "ada@example.com", "name": "Ada", "organizationName": "Example" })
}

async fn grant(State(fake): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let mut fake = fake.lock().unwrap();
    fake.grants.push(body.clone());
    let access = format!("cli_at_grant_{}", fake.grants.len());
    fake.issued.push(access.clone());
    let mut answer = json!({
        "access_token": access,
        "token_type": "Bearer",
        "expires_in": 900,
        "account": account(),
    });
    if body.get("token").is_none() {
        answer["refresh_token"] = json!(fake.refresh_token);
    }
    Json(answer)
}

async fn whoami_route(
    State(fake): State<Shared>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let fake = fake.lock().unwrap();
    let token = body["token"].as_str().unwrap_or_default();
    if fake.issued.iter().any(|issued| issued == token) {
        (StatusCode::OK, Json(json!({ "account": account() })))
    } else {
        (StatusCode::UNAUTHORIZED, Json(json!({})))
    }
}

fn form(body: &str) -> std::collections::HashMap<String, String> {
    reqwest::Url::parse(&format!("http://form.invalid/?{body}"))
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect()
}

async fn token(State(fake): State<Shared>, body: String) -> (StatusCode, Json<Value>) {
    let fields = form(&body);
    let mut fake = fake.lock().unwrap();
    let refused = |error: &str| (StatusCode::BAD_REQUEST, Json(json!({ "error": error })));
    if fields.get("client_id").map(String::as_str) != Some(CLIENT_ID) {
        return refused("invalid_client");
    }
    match fields.get("grant_type").map(String::as_str) {
        Some("refresh_token") => {
            if fake.revoked_grant || fields.get("refresh_token") != Some(&fake.refresh_token) {
                return refused("invalid_grant");
            }
            fake.refreshes += 1;
            fake.refresh_token = format!("cli_rt_{}", fake.refreshes + 1);
            let access = format!("refreshed_{}", fake.refreshes);
            fake.issued.push(access.clone());
            (
                StatusCode::OK,
                Json(json!({
                    "access_token": access,
                    "token_type": "Bearer",
                    "expires_in": 900,
                    "refresh_token": fake.refresh_token,
                })),
            )
        }
        Some("urn:ietf:params:oauth:grant-type:token-exchange") => {
            let subject = fields.get("subject_token").cloned().unwrap_or_default();
            if !fake.issued.contains(&subject) {
                return refused("invalid_grant");
            }
            let scope = fields.get("scope").cloned().unwrap_or_default();
            fake.exchanges
                .push((scope.clone(), fields.get("resource").cloned()));
            (
                StatusCode::OK,
                Json(json!({
                    "access_token": format!("{scope}_{}", fake.exchanges.len()),
                    "token_type": "Bearer",
                    "expires_in": 900,
                })),
            )
        }
        _ => refused("unsupported_grant_type"),
    }
}

async fn revoke(State(fake): State<Shared>, body: String) -> StatusCode {
    let fields = form(&body);
    let mut fake = fake.lock().unwrap();
    if fake.revoke_forbidden {
        return StatusCode::FORBIDDEN;
    }
    if fake.revoke_down {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    fake.revoked
        .push(fields.get("token").cloned().unwrap_or_default());
    fake.revoked_grant = true;
    StatusCode::OK
}

pub(crate) fn run<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(future)
}

/// Makes every short-lived token of the grant file end now.
fn expire_tokens(home: &Path, origin: &str) {
    let mut file = GrantFile::read(home, origin).unwrap().unwrap();
    for held in file.tokens.values_mut() {
        held.expires_at = now() + 10;
    }
    let path = grant_path(home, origin);
    fs::write(path, serde_json::to_vec(&file).unwrap()).unwrap();
}

pub(crate) fn signed_in_home() -> (tempfile::TempDir, Remote, Shared) {
    let (origin, fake) = serve();
    let home = tempfile::tempdir().unwrap();
    let remote = Remote::new(&origin).unwrap().with_home(home.path());
    let account = run(redeem(home.path(), &remote, "device", false)).unwrap();
    assert_eq!(account.describe(), "ada@example.com (Example)");
    (home, remote, fake)
}

/// A dev build keeps its sign-in apart from the release's, in a file, and
/// asks for a fixed grant of one hour where the deployment takes it.
#[test]
fn a_dev_build_signs_in_apart_from_the_release_for_one_hour() {
    let (origin, fake) = serve();
    let home = tempfile::tempdir().unwrap();
    let remote = Remote::new(&origin).unwrap().with_home(home.path());
    // The release's sign-in, which the dev build leaves alone.
    sign_in_for_tests(home.path(), &origin, "release@example.com");
    let release_file = grant_path(home.path(), &origin);
    let release_text = fs::read_to_string(&release_file).unwrap();

    secrets::memory::be_a_dev_build_in_this_thread();
    assert!(signed_in(home.path(), &origin).is_none());
    let started = now();
    run(redeem(home.path(), &remote, "device", true)).unwrap();

    let sent = fake.lock().unwrap().grants.last().cloned().unwrap();
    assert_eq!(sent["lifetimeSeconds"], json!(DEV_GRANT_LIFETIME_SECONDS));
    let dev_file = grant_path(home.path(), &origin);
    assert_ne!(dev_file, release_file);
    assert!(dev_file.to_string_lossy().ends_with(".dev.json"));
    let file = GrantFile::read(home.path(), &origin).unwrap().unwrap();
    assert_eq!(file.store, Store::File);
    let ends_at = file.ends_at.expect("a dev sign-in ends");
    assert!(ends_at >= started + DEV_GRANT_LIFETIME_SECONDS);
    assert!(ends_at <= now() + DEV_GRANT_LIFETIME_SECONDS);
    assert_eq!(
        every_sign_in(home.path())
            .iter()
            .map(|signed| signed.account.email.as_str())
            .collect::<Vec<_>>(),
        vec!["ada@example.com"]
    );
    assert_eq!(fs::read_to_string(&release_file).unwrap(), release_text);
}

/// A deployment of before takes no lifetime: the dev build asks for none,
/// and ends its sign-in after the hour itself, revoking it there.
#[test]
fn a_dev_build_ends_its_sign_in_after_the_hour_also_where_the_deployment_gives_no_end() {
    let (origin, fake) = serve();
    let home = tempfile::tempdir().unwrap();
    let remote = Remote::new(&origin).unwrap().with_home(home.path());
    secrets::memory::be_a_dev_build_in_this_thread();
    run(redeem(home.path(), &remote, "device", false)).unwrap();
    let sent = fake.lock().unwrap().grants.last().cloned().unwrap();
    assert!(sent.get("lifetimeSeconds").is_none());

    let mut file = GrantFile::read(home.path(), &origin).unwrap().unwrap();
    file.ends_at = Some(now() - 1);
    fs::write(
        grant_path(home.path(), &origin),
        serde_json::to_vec(&file).unwrap(),
    )
    .unwrap();
    assert!(matches!(
        run(connect_token(home.path(), &remote)),
        Err(GrantError::SignedOut(_))
    ));
    assert!(!grant_path(home.path(), &origin).exists());
    assert_eq!(fake.lock().unwrap().revoked.len(), 1);
}

/// A dev build that gets this program as an update stops using the store at
/// once: what an earlier build kept there (its sign-in, a setup's token) is
/// neither read, written over nor removed, and nothing asks the person.
#[test]
fn an_updated_dev_build_never_calls_the_store_for_what_an_earlier_build_kept() {
    let (origin, _fake) = serve();
    let home = tempfile::tempdir().unwrap();
    let remote = Remote::new(&origin).unwrap().with_home(home.path());
    // What an earlier build kept: a sign-in in the store, and a setup's token.
    secrets::memory::use_system_store_in_this_thread();
    sign_in_for_tests(home.path(), &origin, "earlier@example.com");
    let mut earlier = GrantFile::read(home.path(), &origin).unwrap().unwrap();
    earlier.store = Store::System;
    earlier.refresh_token = None;
    fs::write(
        grant_path(home.path(), &origin),
        serde_json::to_vec(&earlier).unwrap(),
    )
    .unwrap();
    secrets::write(&origin, "cli_rt_earlier").unwrap();
    let kept = keep_token("s-earlier", "archestra_cst_earlier");
    assert!(kept.starts_with(KEPT));

    secrets::memory::be_a_dev_build_in_this_thread();
    assert!(signed_in(home.path(), &origin).is_none());
    assert!(matches!(
        run(connect_token(home.path(), &remote)),
        Err(GrantError::SignedOut(_))
    ));
    assert_eq!(secrets::read(&origin).unwrap(), None);
    assert!(secrets::write(&origin, "cli_rt_dev").is_err());
    secrets::delete(&origin).unwrap();
    assert_eq!(kept_token(&kept).unwrap(), None);
    forget_kept(&kept);
    // The store still holds what the earlier build kept, untouched.
    let items = secrets::memory::items();
    assert_eq!(
        items.get(&origin).map(String::as_str),
        Some("cli_rt_earlier")
    );
    assert_eq!(
        items.get(&kept_account("s-earlier")).map(String::as_str),
        Some("archestra_cst_earlier")
    );
}

#[test]
fn a_marker_names_its_setup() {
    let token = marker("6b7c5c1e-0000-4000-8000-000000000001");
    assert_eq!(
        marked_setup(&token),
        Some("6b7c5c1e-0000-4000-8000-000000000001")
    );
    assert_eq!(marked_setup("archestra_cst_abc"), None);
    assert_eq!(marked_setup(MARKER), None);
}

#[test]
fn an_approval_signs_in_and_the_refresh_token_stays_out_of_reach() {
    let (home, remote, fake) = signed_in_home();
    let origin = remote.base_url();
    let held = signed_in(home.path(), origin).expect("signed in");
    assert_eq!(held.account.email, "ada@example.com");
    // Tests keep it in the file; a computer keeps it in its system store.
    assert_eq!(held.store, Store::File);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(grant_path(home.path(), origin))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // The connect token of the approval serves until it ends.
    assert_eq!(
        run(connect_token(home.path(), &remote)).unwrap(),
        "cli_at_grant_1"
    );
    assert_eq!(fake.lock().unwrap().refreshes, 0);
    assert_eq!(every_sign_in(home.path()).len(), 1);
}

/// The deployment refused the token that this computer holds: a new one
/// comes from the refresh token. When the sign-in was ended in Archestra,
/// the refresh token is refused too, and the sign-in is over here: the
/// caller asks for a new one.
#[test]
fn a_refused_connect_token_is_renewed_or_ends_the_sign_in() {
    let (home, remote, fake) = signed_in_home();
    assert_eq!(
        run(connect_token_after_refusal(
            home.path(),
            &remote,
            "cli_at_grant_1"
        ))
        .unwrap(),
        "refreshed_1"
    );
    // Another run renewed it meanwhile: its token is the one to try.
    assert_eq!(
        run(connect_token_after_refusal(
            home.path(),
            &remote,
            "cli_at_grant_1"
        ))
        .unwrap(),
        "refreshed_1"
    );
    assert_eq!(fake.lock().unwrap().refreshes, 1);

    fake.lock().unwrap().revoked_grant = true;
    assert!(matches!(
        run(connect_token_after_refusal(
            home.path(),
            &remote,
            "refreshed_1"
        )),
        Err(GrantError::SignedOut(_))
    ));
    assert!(signed_in(home.path(), remote.base_url()).is_none());
}

#[test]
fn a_connect_token_about_to_end_is_renewed_and_the_refresh_token_rotates() {
    let (home, remote, fake) = signed_in_home();
    expire_tokens(home.path(), remote.base_url());
    assert_eq!(
        run(connect_token(home.path(), &remote)).unwrap(),
        "refreshed_1"
    );
    expire_tokens(home.path(), remote.base_url());
    // The rotated refresh token is the one used next: the first one is
    // refused now.
    assert_eq!(
        run(connect_token(home.path(), &remote)).unwrap(),
        "refreshed_2"
    );
    assert_eq!(fake.lock().unwrap().refreshes, 2);
}

/// The last use of a sign-in is the last token the deployment gave: a
/// token of the file does not move it, a new one does. A file of an
/// earlier program, which did not note it, counts from the sign-in.
#[test]
fn the_last_use_is_the_last_token_the_deployment_gave() {
    let (home, remote, _fake) = signed_in_home();
    let origin = remote.base_url().to_owned();
    let set_used_at = |used_at: Option<u64>, signed_in_at: u64| {
        let mut file = GrantFile::read(home.path(), &origin).unwrap().unwrap();
        file.used_at = used_at;
        file.signed_in_at = signed_in_at;
        let path = grant_path(home.path(), &origin);
        fs::write(path, serde_json::to_vec(&file).unwrap()).unwrap();
    };
    let last_used = || signed_in(home.path(), &origin).unwrap().last_used_at;

    set_used_at(None, 1_000);
    assert_eq!(last_used(), 1_000, "an earlier program's file");
    let bytes = fs::read(grant_path(home.path(), &origin)).unwrap();
    assert!(
        !String::from_utf8(bytes).unwrap().contains("usedAt"),
        "an earlier program's file has no usedAt"
    );

    set_used_at(Some(2_000), 1_000);
    run(connect_token(home.path(), &remote)).unwrap();
    assert_eq!(last_used(), 2_000, "the token of the file is no new use");

    expire_tokens(home.path(), &origin);
    let before = now();
    run(connect_token(home.path(), &remote)).unwrap();
    assert!(last_used() >= before, "a refresh is a use");
    assert_eq!(
        every_sign_in(home.path())[0].last_used_at,
        last_used(),
        "every sign-in says the same"
    );
}

#[test]
fn two_programs_that_need_a_token_at_once_refresh_once() {
    let (home, remote, fake) = signed_in_home();
    expire_tokens(home.path(), remote.base_url());
    let tokens: Vec<String> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let (home, remote) = (home.path(), remote.clone());
                scope.spawn(move || run(connect_token(home, &remote)).unwrap())
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect()
    });
    assert!(
        tokens.iter().all(|token| token == "refreshed_1"),
        "{tokens:?}"
    );
    assert_eq!(fake.lock().unwrap().refreshes, 1);
}

#[test]
fn an_app_gets_a_token_for_its_gateway_or_the_proxy_and_it_is_kept_while_it_lasts() {
    let (home, remote, fake) = signed_in_home();
    let gateway = Purpose::Mcp {
        resource: format!("{}/v1/mcp/prod", remote.base_url()),
    };
    let first = run(token_for(home.path(), &remote, &gateway)).unwrap();
    let again = run(token_for(home.path(), &remote, &gateway)).unwrap();
    assert_eq!(first, again);
    let proxy = run(token_for(home.path(), &remote, &Purpose::Llm)).unwrap();
    assert_ne!(proxy.token, first.token);
    assert_eq!(
        fake.lock().unwrap().exchanges,
        vec![
            (
                "mcp".to_owned(),
                Some(format!("{}/v1/mcp/prod", remote.base_url()))
            ),
            ("llm:proxy".to_owned(), None),
        ]
    );
}

/// An app that keeps its token for a while (Claude Desktop keeps what its
/// credential helper printed for five minutes) gets one that lasts longer:
/// a token that the other apps still take, with two minutes left, would
/// be refused in the minutes after.
#[test]
fn an_app_that_keeps_its_token_gets_one_that_outlasts_it() {
    let (home, remote, fake) = signed_in_home();
    let first = run(token_for(home.path(), &remote, &Purpose::Llm)).unwrap();
    // Two minutes left of every token, the program's own too.
    let mut file = GrantFile::read(home.path(), remote.base_url())
        .unwrap()
        .unwrap();
    for held in file.tokens.values_mut() {
        held.expires_at = now() + 120;
    }
    fs::write(
        grant_path(home.path(), remote.base_url()),
        serde_json::to_vec(&file).unwrap(),
    )
    .unwrap();
    let refreshes = fake.lock().unwrap().refreshes;
    // Enough for an app that asks at each request.
    let short = run(token_for(home.path(), &remote, &Purpose::Llm)).unwrap();
    assert_eq!(short.token, first.token);
    // Not for one that keeps it seven minutes: a new token, exchanged for
    // a token of the program that lasts as long.
    let lasting = run(token_lasting(home.path(), &remote, &Purpose::Llm, 420)).unwrap();
    assert_ne!(lasting.token, first.token);
    assert!(lasting.expires_at > now() + 420);
    assert_eq!(fake.lock().unwrap().refreshes, refreshes + 1);
    // The new one serves the next ask of both.
    let again = run(token_lasting(home.path(), &remote, &Purpose::Llm, 420)).unwrap();
    assert_eq!(again, lasting);
    assert_eq!(
        run(token_for(home.path(), &remote, &Purpose::Llm)).unwrap(),
        lasting
    );
    assert_eq!(fake.lock().unwrap().exchanges.len(), 2);
}

#[test]
fn a_refused_refresh_signs_this_computer_out() {
    let (home, remote, fake) = signed_in_home();
    fake.lock().unwrap().revoked_grant = true;
    expire_tokens(home.path(), remote.base_url());
    assert!(matches!(
        run(token_for(home.path(), &remote, &Purpose::Llm)),
        Err(GrantError::SignedOut(_))
    ));
    assert!(signed_in(home.path(), remote.base_url()).is_none());
}

#[test]
fn a_later_approval_joins_the_grant_this_computer_holds() {
    let (home, remote, fake) = signed_in_home();
    run(redeem(home.path(), &remote, "second", false)).unwrap();
    let fake = fake.lock().unwrap();
    assert_eq!(fake.grants[1]["token"], json!("cli_at_grant_1"));
    // The refresh token stays the one of the first approval.
    let file = GrantFile::read(home.path(), remote.base_url())
        .unwrap()
        .unwrap();
    assert_eq!(file.refresh_token.as_deref(), Some("cli_rt_1"));
    assert_eq!(file.fresh(CONNECT).as_deref(), Some("cli_at_grant_2"));
}

#[test]
fn whoami_names_the_account_of_the_grant() {
    let (home, remote, _fake) = signed_in_home();
    assert_eq!(
        run(whoami(home.path(), &remote)).unwrap().email,
        "ada@example.com"
    );
}

#[test]
fn a_sign_out_revokes_the_refresh_token_and_forgets_the_grant() {
    let (home, remote, fake) = signed_in_home();
    run(sign_out(home.path(), &remote)).unwrap();
    assert_eq!(fake.lock().unwrap().revoked, vec!["cli_rt_1".to_owned()]);
    assert!(signed_in(home.path(), remote.base_url()).is_none());
    // Signed out, a setup of the grant asks for the approval again.
    assert!(matches!(
        run(remote.credential(&marker("setup"))),
        Err(RemoteError::SignedOut { .. })
    ));
}

/// Each end by its origin, in the words of `Debug`.
fn ends(ended: &[EndedSignIn]) -> Vec<(&str, String)> {
    ended
        .iter()
        .map(|ended| (ended.origin.as_str(), format!("{:?}", ended.end)))
        .collect()
}

/// The deployment revokes the refresh token of the system store, and
/// nothing of the sign-in stays: no file, no folder, no item.
#[test]
fn an_uninstall_ends_the_sign_in_in_the_deployment_the_file_and_the_store() {
    let (home, remote, fake) = signed_in_home();
    let origin = remote.base_url();
    in_system_store(home.path(), origin);
    assert!(secrets::read(&tokens_account(origin)).unwrap().is_some());
    // The lock of a run that was killed, for a sign-in that is gone.
    fs::create_dir(grants_dir(home.path()).join("0123456789abcdef.lock")).unwrap();

    let ended = run(end_every_sign_in(home.path()));

    assert_eq!(ends(&ended), [(origin, "SignedOut".to_owned())]);
    assert_eq!(fake.lock().unwrap().revoked, ["cli_rt_1"]);
    assert_eq!(secrets::read(origin).unwrap(), None);
    assert_eq!(secrets::read(&tokens_account(origin)).unwrap(), None);
    assert!(!grants_dir(home.path()).exists());
    // A second uninstall, or one with no sign-in, has nothing to end.
    assert!(run(end_every_sign_in(home.path())).is_empty());
    assert!(!grants_dir(home.path()).exists());
}

/// One deployment that does not answer, or that fails the revoke, keeps
/// neither its own sign-in on this computer nor the others.
#[test]
fn an_uninstall_ends_every_sign_in_also_where_a_deployment_does_not() {
    let (home, first, first_fake) = signed_in_home();
    let (second, second_fake) = serve();
    let (down, down_fake) = serve();
    for origin in [&second, &down] {
        let remote = Remote::new(origin).unwrap().with_home(home.path());
        run(redeem(home.path(), &remote, "device", false)).unwrap();
    }
    down_fake.lock().unwrap().revoke_down = true;
    // Nothing listens there.
    let unreachable = "http://127.0.0.1:9";
    sign_in_for_tests(home.path(), unreachable, "ada@example.com");

    let ended = run(end_every_sign_in(home.path()));

    let mut expected = [
        (first.base_url(), "SignedOut".to_owned()),
        (second.as_str(), "SignedOut".to_owned()),
        (down.as_str(), "ForgottenHere".to_owned()),
        (unreachable, "ForgottenHere".to_owned()),
    ];
    expected.sort();
    assert_eq!(ends(&ended), expected);
    assert_eq!(first_fake.lock().unwrap().revoked.len(), 1);
    assert_eq!(second_fake.lock().unwrap().revoked.len(), 1);
    assert!(!grants_dir(home.path()).exists());
}

/// The person reads "signed out" only where the deployment said so: not
/// after a refusal, and not where no refresh token was left to send.
#[test]
fn an_uninstall_claims_no_sign_out_that_the_deployment_did_not_confirm() {
    let (home, refused, fake) = signed_in_home();
    fake.lock().unwrap().revoke_forbidden = true;
    let ended = run(end_every_sign_in(home.path()));
    assert_eq!(
        ends(&ended),
        [(refused.base_url(), "ForgottenHere".to_owned())]
    );

    let (home, lost, fake) = signed_in_home();
    in_system_store(home.path(), lost.base_url());
    secrets::delete(lost.base_url()).unwrap();
    let ended = run(end_every_sign_in(home.path()));
    assert_eq!(
        ends(&ended),
        [(lost.base_url(), "ForgottenHere".to_owned())]
    );
    assert!(fake.lock().unwrap().revoked.is_empty());
    assert!(!grants_dir(home.path()).exists());
}

/// The release cannot tell what a dev build's sign-in is for, and a dev
/// build cannot read the release's: each uninstall ends its own only.
#[test]
fn an_uninstall_leaves_the_sign_in_of_the_other_kind_of_build() {
    let (home, remote, fake) = signed_in_home();
    let release_file = grant_path(home.path(), remote.base_url());
    secrets::memory::be_a_dev_build_in_this_thread();
    assert!(run(end_every_sign_in(home.path())).is_empty());
    assert!(release_file.exists());

    run(redeem(home.path(), &remote, "device", false)).unwrap();
    assert_eq!(run(end_every_sign_in(home.path())).len(), 1);
    assert!(!grant_path(home.path(), remote.base_url()).exists());
    assert!(release_file.exists());
    assert_eq!(fake.lock().unwrap().revoked.len(), 1);
}

/// A credential store that does not answer keeps its items: the uninstall
/// goes on, says so, and leaves the file that names them.
#[test]
fn an_uninstall_says_when_the_store_keeps_the_sign_in() {
    let (home, remote, _fake) = signed_in_home();
    let origin = remote.base_url();
    in_system_store(home.path(), origin);
    secrets::memory::have_no_system_store_in_this_thread();

    let ended = run(end_every_sign_in(home.path()));

    assert!(
        matches!(&ended[..], [EndedSignIn { end: SignInEnd::StaysHere(reason), .. }]
            if reason.ends_with("did not answer: there is none")),
        "{ended:?}"
    );
    assert!(holds_sign_in(home.path(), origin));
}

/// The MCP bridge and the session uploads sign this device in with the
/// grant: one call with a connect token, no approval. With no grant for
/// the deployment there is nothing to sign in with.
#[test]
fn the_device_of_the_bridge_signs_in_with_the_grant() {
    let (home, remote, fake) = signed_in_home();
    let http = crate::bridge::http_client().unwrap();
    let config = run(crate::bridge::sign_in::with_grant(
        home.path(),
        &http,
        remote.base_url(),
    ))
    .expect("a device");
    assert_eq!(config.api_key, "archestra_dev_1");
    assert_eq!(config.tunnel_id, "tunnel_0123456789abcdef0123456789abcdef");
    assert_eq!(config.base_url, remote.base_url());
    let devices = fake.lock().unwrap().devices.clone();
    assert_eq!(devices.len(), 1);
    assert!(
        devices[0]["token"]
            .as_str()
            .is_some_and(|token| token.starts_with("cli_at_")),
        "{devices:?}"
    );

    let other = tempfile::tempdir().unwrap();
    assert!(
        run(crate::bridge::sign_in::with_grant(
            other.path(),
            &http,
            remote.base_url(),
        ))
        .is_none()
    );

    // A deployment that takes the grant's tokens for the device: the device
    // gets no key, and the program has one credential, the grant.
    fake.lock().unwrap().grant_device = true;
    let keyless = run(crate::bridge::sign_in::with_grant(
        home.path(),
        &http,
        remote.base_url(),
    ))
    .expect("a device");
    assert!(keyless.grant);
    assert_eq!(keyless.api_key, "");
    assert_eq!(fake.lock().unwrap().devices[1]["withoutKey"], json!(true));
}

/// The grant of `signed_in_home`, moved to the system store as a computer
/// with one keeps it: the refresh token and the short-lived tokens there.
fn in_system_store(home: &Path, origin: &str) {
    let mut file = GrantFile::read_with_tokens(home, origin).unwrap().unwrap();
    let refresh_token = file.refresh_token.take().expect("a refresh token");
    file.store = Store::System;
    file.keep_refresh_token(&refresh_token).unwrap();
    file.write(home).unwrap();
}

/// The text of the grant file.
fn grant_text(home: &Path, origin: &str) -> String {
    fs::read_to_string(grant_path(home, origin)).unwrap()
}

/// With a system store, the file has no secret: not the refresh token, and
/// not the short-lived tokens, which are in the store beside it.
#[test]
fn a_system_store_keeps_every_token_and_the_file_none() {
    let (home, remote, _fake) = signed_in_home();
    let origin = remote.base_url();
    in_system_store(home.path(), origin);
    let gateway = Purpose::Mcp {
        resource: format!("{origin}/v1/mcp/prod"),
    };
    let held = run(token_for(home.path(), &remote, &gateway)).unwrap();
    assert_eq!(
        run(connect_token(home.path(), &remote)).unwrap(),
        "cli_at_grant_1"
    );
    let text = grant_text(home.path(), origin);
    // The messages name no token: a test log is no place for one.
    for (index, secret) in ["cli_rt", "cli_at_grant_1", held.token.as_str()]
        .into_iter()
        .enumerate()
    {
        assert!(!text.contains(secret), "token {index} is in the grant file");
    }
    assert!(
        !text.contains("refreshToken") && !text.contains("tokens"),
        "the grant file has a token field"
    );
    let kept = secrets::read(&tokens_account(origin)).unwrap().unwrap();
    assert!(
        kept.contains("cli_at_grant_1") && kept.contains(&held.token),
        "the store does not have both tokens"
    );
    // The tray icon reads who is signed in from the file alone.
    assert_eq!(
        signed_in(home.path(), origin).map(|held| held.store),
        Some(Store::System)
    );
    // The same token is served again, from the store.
    assert_eq!(
        run(token_for(home.path(), &remote, &gateway)).unwrap(),
        held
    );
}

/// A file of an older program has the short-lived tokens while the refresh
/// token is in the system store: they are used, and moved into the store.
#[test]
fn the_tokens_an_older_program_left_in_the_file_move_to_the_system_store() {
    let (home, remote, fake) = signed_in_home();
    let origin = remote.base_url();
    in_system_store(home.path(), origin);
    let path = grant_path(home.path(), origin);
    let mut older: Value = serde_json::from_str(&grant_text(home.path(), origin)).unwrap();
    older["tokens"] = json!({ "connect": { "token": "cli_at_older", "expiresAt": now() + 600 } });
    fs::write(&path, older.to_string()).unwrap();
    secrets::delete(&tokens_account(origin)).unwrap();

    assert_eq!(
        run(connect_token(home.path(), &remote)).unwrap(),
        "cli_at_older"
    );
    assert_eq!(fake.lock().unwrap().refreshes, 0);
    assert!(!grant_text(home.path(), origin).contains("cli_at_older"));
    assert!(
        secrets::read(&tokens_account(origin))
            .unwrap()
            .is_some_and(|kept| kept.contains("cli_at_older"))
    );
}

/// Forgetting the sign-in takes both items out of the system store.
#[test]
fn a_forgotten_grant_leaves_nothing_in_the_system_store() {
    let (home, remote, _fake) = signed_in_home();
    let origin = remote.base_url();
    in_system_store(home.path(), origin);
    assert!(secrets::read(origin).unwrap().is_some());
    assert!(secrets::read(&tokens_account(origin)).unwrap().is_some());
    forget(home.path(), origin).unwrap();
    assert_eq!(secrets::read(origin).unwrap(), None);
    assert_eq!(secrets::read(&tokens_account(origin)).unwrap(), None);
    assert!(signed_in(home.path(), origin).is_none());
}

/// A setup's own token (a deployment from before the grant) goes into the
/// system store, and files keep what names it there. The grant's marker,
/// and any token on a computer with no store, stay as they are.
#[test]
fn a_setup_token_is_kept_in_the_system_store() {
    assert_eq!(
        keep_token("s-file", "archestra_cst_file"),
        "archestra_cst_file"
    );
    secrets::memory::use_system_store_in_this_thread();
    let kept = keep_token("s-kept", "archestra_cst_secret");
    assert_eq!(kept, "archestra-kept:s-kept");
    assert_eq!(
        kept_token(&kept).unwrap().as_deref(),
        Some("archestra_cst_secret")
    );
    assert_eq!(keep_token("s-kept", &kept), kept);
    assert_eq!(keep_token("s-grant", &marker("s-grant")), marker("s-grant"));
    assert_eq!(
        kept_token("archestra_cst_plain").unwrap().as_deref(),
        Some("archestra_cst_plain")
    );
    // With no setup id, a digest of the token names it.
    let unnamed = keep_token("", "archestra_cst_unnamed");
    assert!(unnamed.starts_with("archestra-kept:"));
    assert!(!unnamed.contains("unnamed"));
    assert_eq!(
        kept_token(&unnamed).unwrap().as_deref(),
        Some("archestra_cst_unnamed")
    );
    // Its setup revoked: the token leaves the store, and the reference
    // names no token any more.
    forget_kept(&kept);
    assert_eq!(kept_token(&kept).unwrap(), None);
}

/// What a test sees of `archestra` in the background: the config files it
/// was asked to start.
#[derive(Default)]
pub(crate) struct Started(pub(crate) Mutex<Vec<std::path::PathBuf>>);

impl crate::contexts::BridgeControl for Started {
    fn status(&self, _: &Path) -> Result<crate::agent::autostart::Status, String> {
        Ok(crate::agent::autostart::Status { running: false })
    }

    /// Turns it on, as the start of the OS does.
    fn start(&self, _: &Path, config: &Path) -> Result<(), String> {
        crate::bridge::turn_on(config).map_err(|error| error.to_string())?;
        self.0.lock().unwrap().push(config.to_owned());
        Ok(())
    }
}

/// `home` with the deployment of `base_url` as its connected context.
pub(crate) fn connected_to(home: &Path, base_url: &str) {
    let mut contexts = crate::contexts::load(home).ready().unwrap();
    let id = contexts.add(base_url, None);
    contexts.current = Some(id);
    contexts.disconnected = false;
    crate::contexts::save(home, &contexts).unwrap();
}

/// A connect or a login that ends well links the MCP bridge of the
/// connected deployment with the sign-in, and starts it: no approval in the
/// browser. The sign-in after a logout gives a new key to a bridge that the
/// logout turned off; a linked bridge, or one the person stopped, stays as
/// it is.
#[test]
fn a_connect_with_the_sign_in_links_the_bridge_and_starts_it() {
    use crate::bridge::link::{Linked, with_login};
    let (home, remote, fake) = signed_in_home();
    connected_to(home.path(), remote.base_url());
    let started = Started::default();

    let linked = run(with_login(home.path(), remote.base_url(), &started));
    assert_eq!(linked, Linked::Started);
    let contexts = crate::contexts::load(home.path()).ready().unwrap();
    let context = contexts.connected().unwrap();
    assert!(context.is_linked(home.path()));
    let path = context.bridge_config_path(home.path()).unwrap();
    let config = crate::bridge::config::Config::load(&path).unwrap().unwrap();
    assert_eq!(config.control_plane.api_key, "archestra_dev_1");
    assert_eq!(*started.0.lock().unwrap(), std::slice::from_ref(&path));
    assert_eq!(fake.lock().unwrap().devices.len(), 1);

    // Linked: a connect changes nothing, whether the bridge runs or not.
    let linked = run(with_login(home.path(), remote.base_url(), &started));
    assert_eq!(linked, Linked::Nothing);
    assert_eq!(fake.lock().unwrap().devices.len(), 1);

    // Off after a logout: a login registers the device again and starts it.
    assert!(crate::bridge::turn_off_for_sign_out(&path).unwrap());
    let linked = run(with_login(home.path(), remote.base_url(), &started));
    assert_eq!(linked, Linked::Started);
    assert_eq!(fake.lock().unwrap().devices.len(), 2);
    assert_eq!(started.0.lock().unwrap().len(), 2);
    let config = crate::bridge::config::Config::load(&path).unwrap().unwrap();
    assert_eq!(config.control_plane.api_key, "archestra_dev_2");

    // Stopped by the person (`archestra bridge stop`): a login leaves it
    // off, and a logout keeps the person's stop.
    crate::bridge::turn_off(&path).unwrap();
    assert!(!crate::bridge::turn_off_for_sign_out(&path).unwrap());
    let linked = run(with_login(home.path(), remote.base_url(), &started));
    assert_eq!(linked, Linked::Nothing);
    assert_eq!(fake.lock().unwrap().devices.len(), 2);
    assert!(!crate::bridge::off_for_sign_out(&path));
}

/// A sign-in of the session uploads writes the config file and does not
/// start the bridge: the link starts it with that key, and registers no
/// other device.
#[test]
fn a_bridge_signed_in_for_the_uploads_starts_with_its_key() {
    use crate::bridge::link::{Linked, with_login};
    let (home, remote, fake) = signed_in_home();
    connected_to(home.path(), remote.base_url());
    let started = Started::default();
    assert_eq!(
        run(with_login(home.path(), remote.base_url(), &started)),
        Linked::Started
    );
    let contexts = crate::contexts::load(home.path()).ready().unwrap();
    let path = contexts
        .connected()
        .unwrap()
        .bridge_config_path(home.path())
        .unwrap();
    crate::bridge::mark_not_started(&path).unwrap();
    assert!(crate::bridge::never_started(&path));

    assert_eq!(
        run(with_login(home.path(), remote.base_url(), &started)),
        Linked::Started
    );
    assert_eq!(fake.lock().unwrap().devices.len(), 1);
    assert_eq!(started.0.lock().unwrap().len(), 2);
    assert!(crate::bridge::is_on(&path));

    // A logout after a sign-in of the uploads: the key goes, and the next
    // sign-in gives the bridge a new one.
    crate::bridge::mark_not_started(&path).unwrap();
    assert!(!crate::bridge::turn_off_for_sign_out(&path).unwrap());
    assert!(crate::bridge::off_for_sign_out(&path));

    // The person's stop stays: a sign-in of the uploads does not change it,
    // nor does a logout.
    crate::bridge::turn_off(&path).unwrap();
    crate::bridge::mark_not_started(&path).unwrap();
    assert!(!crate::bridge::never_started(&path));
    assert!(!crate::bridge::turn_off_for_sign_out(&path).unwrap());
    assert!(!crate::bridge::off_for_sign_out(&path));
}

/// A first link whose start fails leaves a bridge that was never started,
/// not one the person stopped: the next link starts it with its key.
#[test]
fn a_first_link_that_does_not_start_links_again() {
    use crate::bridge::link::{Linked, with_login};
    struct Refused;
    impl crate::contexts::BridgeControl for Refused {
        fn status(&self, _: &Path) -> Result<crate::agent::autostart::Status, String> {
            Ok(crate::agent::autostart::Status { running: false })
        }
        fn start(&self, _: &Path, _: &Path) -> Result<(), String> {
            Err("the OS refused".to_owned())
        }
    }
    let (home, remote, fake) = signed_in_home();
    connected_to(home.path(), remote.base_url());
    assert_eq!(
        run(with_login(home.path(), remote.base_url(), &Refused)),
        Linked::NotStarted("the OS refused".to_owned())
    );
    let started = Started::default();
    assert_eq!(
        run(with_login(home.path(), remote.base_url(), &started)),
        Linked::Started
    );
    assert_eq!(fake.lock().unwrap().devices.len(), 1);

    // The same after a logout: the new key is kept for the next try.
    let contexts = crate::contexts::load(home.path()).ready().unwrap();
    let path = contexts
        .connected()
        .unwrap()
        .bridge_config_path(home.path())
        .unwrap();
    assert!(crate::bridge::turn_off_for_sign_out(&path).unwrap());
    assert_eq!(
        run(with_login(home.path(), remote.base_url(), &Refused)),
        Linked::NotStarted("the OS refused".to_owned())
    );
    assert_eq!(fake.lock().unwrap().devices.len(), 2);
    assert_eq!(
        run(with_login(home.path(), remote.base_url(), &started)),
        Linked::Started
    );
    assert_eq!(fake.lock().unwrap().devices.len(), 2);
}

/// A sign-in saves its key under the lock of the links: a key that another
/// program saved meanwhile stays, and the rejected key it replaced does
/// not.
#[test]
fn a_sign_in_keeps_a_key_that_another_link_saved_meanwhile() {
    use crate::bridge::config::{Config, ControlPlaneConfig};
    let (home, remote, _fake) = signed_in_home();
    let path = home.path().join("bridge.yaml");
    // Each registration is a device of its own: its tunnel id and its key.
    let device = |n: u32| {
        Config::new(ControlPlaneConfig {
            base_url: remote.base_url().to_owned(),
            tunnel_id: format!("tunnel_{n:032}"),
            api_key: format!("archestra_dev_{n}"),
            grant: false,
        })
    };
    let http = crate::bridge::http_client().unwrap();
    let save = |before: Option<u32>, n: u32| {
        let before = before.map(|before| format!("tunnel_{before:032}"));
        run(crate::bridge::link::save_signed_in(
            Some(home.path()),
            &http,
            &path,
            before.as_deref(),
            device(n),
        ))
        .unwrap()
        .control_plane
        .api_key
    };
    assert_eq!(save(None, 1), "archestra_dev_1");
    // Another program saved device 1 while this sign-in ran from nothing.
    assert_eq!(save(None, 2), "archestra_dev_1");
    // This sign-in replaced the rejected device 1: its device is saved.
    assert_eq!(save(Some(1), 3), "archestra_dev_3");
    let saved = Config::load(&path).unwrap().unwrap();
    assert_eq!(saved.control_plane.api_key, "archestra_dev_3");
}

/// The tray icon and a command can link at once: the second waits for the
/// first, finds the bridge linked, and registers no second device.
#[test]
fn two_links_at_once_register_one_device() {
    use crate::bridge::link::{Linked, with_login};
    let (home, remote, fake) = signed_in_home();
    connected_to(home.path(), remote.base_url());
    let started = Started::default();
    let ends: Vec<Linked> = std::thread::scope(|scope| {
        let links: Vec<_> = (0..2)
            .map(|_| scope.spawn(|| run(with_login(home.path(), remote.base_url(), &started))))
            .collect();
        links.into_iter().map(|link| link.join().unwrap()).collect()
    });
    assert_eq!(
        ends.iter().filter(|end| **end == Linked::Started).count(),
        1,
        "{ends:?}"
    );
    assert_eq!(fake.lock().unwrap().devices.len(), 1);
    assert_eq!(started.0.lock().unwrap().len(), 1);
}

/// With no sign-in, or with another deployment connected, the bridge is
/// not linked: `archestra bridge start` links it, with its approval.
#[test]
fn with_no_sign_in_the_bridge_waits_for_its_set_up() {
    use crate::bridge::link::{Linked, with_login};
    let (home, remote, fake) = signed_in_home();
    let started = Started::default();
    // Another deployment is connected.
    connected_to(home.path(), "https://other.example.com");
    let linked = run(with_login(home.path(), remote.base_url(), &started));
    assert_eq!(linked, Linked::Nothing);

    // No sign-in for the connected deployment.
    let other = tempfile::tempdir().unwrap();
    connected_to(other.path(), remote.base_url());
    let linked = run(with_login(other.path(), remote.base_url(), &started));
    assert_eq!(linked, Linked::Nothing);
    let contexts = crate::contexts::load(other.path()).ready().unwrap();
    assert!(!contexts.connected().unwrap().is_linked(other.path()));
    assert!(started.0.lock().unwrap().is_empty());
    assert!(fake.lock().unwrap().devices.is_empty());
}

/// A dev sign-in past its hour, of a deployment that gave it no end, holds
/// a grant that lasts 30 days: its file goes only once the deployment
/// revoked it, and a run while the deployment is down tries again later.
#[test]
fn an_ended_dev_sign_in_stays_until_the_deployment_revoked_it() {
    let (origin, fake) = serve();
    let home = tempfile::tempdir().unwrap();
    let remote = Remote::new(&origin).unwrap().with_home(home.path());
    secrets::memory::be_a_dev_build_in_this_thread();
    run(redeem(home.path(), &remote, "device", false)).unwrap();
    let mut file = GrantFile::read(home.path(), &origin).unwrap().unwrap();
    file.ends_at = Some(now() - 1);
    let path = grant_path(home.path(), &origin);
    fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();

    fake.lock().unwrap().revoke_down = true;
    assert!(matches!(
        run(connect_token(home.path(), &remote)),
        Err(GrantError::SignedOut(_))
    ));
    assert!(path.exists());
    assert!(fake.lock().unwrap().revoked.is_empty());
    // Over, though its file waits; a sign-out still finds it.
    assert!(signed_in(home.path(), &origin).is_none());
    assert!(every_sign_in(home.path()).is_empty());
    assert!(holds_sign_in(home.path(), &origin));
    // No new sign-in in its place while the revoke waits: the file keeps
    // the only token that revokes it.
    let before = fs::read_to_string(&path).unwrap();
    assert!(matches!(
        run(redeem(home.path(), &remote, "device", false)),
        Err(GrantError::NotRevoked(_))
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), before);

    fake.lock().unwrap().revoke_down = false;
    assert!(matches!(
        run(connect_token(home.path(), &remote)),
        Err(GrantError::SignedOut(_))
    ));
    assert!(!path.exists());
    assert_eq!(fake.lock().unwrap().revoked.len(), 1);
}

/// A setup token that an earlier build kept in the Keychain is out of a
/// dev build's reach: its revoke fails, so it waits for the release, and
/// the setup stays revocable. The release reads it and revokes it.
#[test]
fn a_dev_build_leaves_the_revoke_of_a_kept_setup_token_to_the_release() {
    let (origin, _fake) = serve();
    let home = tempfile::tempdir().unwrap();
    let remote = Remote::new(&origin).unwrap().with_home(home.path());
    secrets::memory::use_system_store_in_this_thread();
    let kept = keep_token("s-kept", "archestra_cst_kept");
    assert!(kept.starts_with(KEPT));
    assert!(!kept_out_of_reach(&kept));

    secrets::memory::be_a_dev_build_in_this_thread();
    assert!(kept_out_of_reach(&kept));
    assert!(run(remote.revoke(&kept)).is_err());
    assert!(!kept_out_of_reach("archestra_cst_plain"));
}
