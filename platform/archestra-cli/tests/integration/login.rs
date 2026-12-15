//! `archestra login` and `archestra logout`, against the mock Archestra and
//! a temp home folder. The test is the browser: it follows the authorization
//! URL, and Archestra sends it back to the program.

use std::collections::HashMap;

use archestra_cli::layout;
use archestra_cli::login::{
    Credential, LoginArgs, LoginError, LogoutOutcome, authorization, credential, login_in,
    logout_in,
};
use axum::http::StatusCode;

use crate::mock_control_plane::{MockControlPlane, token_pair};

fn args(mock: &MockControlPlane) -> LoginArgs {
    LoginArgs {
        // A `/` at the end, as a person can paste it.
        url: Some(format!("{}/", mock.base_url)),
        no_open: true,
    }
}

/// The browser of the person: opens the URL and follows the redirect of
/// Archestra back to the program.
fn browser(url: &str) {
    let url = url.to_owned();
    tokio::spawn(async move {
        let _ = reqwest::Client::new().get(url).send().await;
    });
}

async fn log_in(mock: &MockControlPlane, home: &std::path::Path) -> Credential {
    login_in(home, &args(mock), browser).await.expect("login")
}

#[tokio::test]
async fn a_login_keeps_the_tokens_that_archestra_gave_for_the_person() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");

    let logged_in = log_in(&mock, home.path()).await;

    let (access_token, refresh_token) = token_pair(1);
    assert_eq!(logged_in.url, mock.base_url);
    assert_eq!(logged_in.access_token, access_token);
    assert_eq!(logged_in.refresh_token, refresh_token);
    assert_eq!(logged_in.user, "anna@example.com");
    // The next command of the program reads the same login.
    assert_eq!(credential(home.path()).expect("read"), Some(logged_in));
    // The program asked as the public client, with PKCE, for the API and a
    // refresh token.
    let asked: &HashMap<String, String> = &mock.authorizations()[0];
    assert_eq!(asked["client_id"], "archestra-cli");
    assert_eq!(asked["code_challenge_method"], "S256");
    assert_eq!(asked["scope"], "api offline_access");
    assert!(asked["state"].len() >= 16);
    // An install after it needs no address.
    assert_eq!(
        archestra_cli::update::archestra_url(home.path()),
        Some(mock.base_url.clone())
    );
}

#[tokio::test]
async fn an_answer_with_another_state_is_refused_and_the_login_goes_on() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");
    // Another page on this computer guesses the port, not the state.
    let forged_then_real = |url: &str| {
        let url = url.to_owned();
        tokio::spawn(async move {
            let query: HashMap<String, String> = reqwest::Url::parse(&url)
                .expect("a URL")
                .query_pairs()
                .into_owned()
                .collect();
            let forged = format!("{}?code=stolen&state=guess", query["redirect_uri"]);
            let answer = reqwest::Client::new().get(forged).send().await;
            assert_eq!(answer.expect("an answer").status().as_u16(), 400);
            let _ = reqwest::Client::new().get(url).send().await;
        });
    };

    let logged_in = login_in(home.path(), &args(&mock), forged_then_real)
        .await
        .expect("login");

    assert_eq!(logged_in.access_token, token_pair(1).0);
}

#[tokio::test]
async fn a_second_login_needs_no_address_and_takes_the_place_of_the_first() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");
    log_in(&mock, home.path()).await;

    let second = login_in(home.path(), &LoginArgs::default(), browser)
        .await
        .expect("second login");

    assert_eq!(second.url, mock.base_url);
    assert_eq!(second.refresh_token, token_pair(2).1);
    // The first login is revoked in Archestra.
    assert_eq!(mock.refresh_tokens(), vec![token_pair(2).1]);
}

#[tokio::test]
async fn a_denied_login_keeps_nothing() {
    let mock = MockControlPlane::start().await;
    mock.deny_the_login();
    let home = tempfile::tempdir().expect("temp home");

    let error = login_in(home.path(), &args(&mock), browser)
        .await
        .expect_err("no login");

    assert!(matches!(error, LoginError::Denied), "{error}");
    assert_eq!(credential(home.path()).expect("read"), None);
    assert!(mock.refresh_tokens().is_empty());
}

#[tokio::test]
async fn a_first_login_needs_the_address_and_a_secure_one() {
    let home = tempfile::tempdir().expect("temp home");

    let error = login_in(home.path(), &LoginArgs::default(), browser)
        .await
        .expect_err("no address");
    assert!(matches!(error, LoginError::UrlRequired));

    let insecure = LoginArgs {
        url: Some("http://archestra.example.com".to_owned()),
        no_open: true,
    };
    let error = login_in(home.path(), &insecure, browser)
        .await
        .expect_err("not https");
    assert!(matches!(error, LoginError::InvalidUrl(_)));
}

#[tokio::test]
async fn an_access_token_that_is_still_good_is_used_as_it_is() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");
    log_in(&mock, home.path()).await;

    let header = authorization(home.path(), false).await.expect("a header");

    assert_eq!(header, format!("Bearer {}", token_pair(1).0));
    assert_eq!(mock.refresh_tokens(), vec![token_pair(1).1]);
}

#[tokio::test]
async fn an_access_token_near_its_end_is_replaced_with_the_refresh_token() {
    let mock = MockControlPlane::start().await;
    mock.access_tokens_last(30);
    let home = tempfile::tempdir().expect("temp home");
    log_in(&mock, home.path()).await;
    mock.access_tokens_last(3600);

    let header = authorization(home.path(), false).await.expect("a header");

    // A new pair: the refresh token before it works one time.
    assert_eq!(header, format!("Bearer {}", token_pair(2).0));
    assert_eq!(mock.refresh_tokens(), vec![token_pair(2).1]);
    let kept = credential(home.path()).expect("read").expect("a login");
    assert_eq!(kept.refresh_token, token_pair(2).1);
    assert_eq!(kept.user, "anna@example.com");
    // The new one is good: it is not replaced again.
    let again = authorization(home.path(), false).await.expect("a header");
    assert_eq!(again, header);
}

#[tokio::test]
async fn a_token_that_archestra_refused_is_replaced_one_time_by_two_programs() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");
    log_in(&mock, home.path()).await;
    mock.end_the_access_tokens();

    // Two programs get a 401 at the same time, and both ask for a new token.
    let (first, second) = tokio::join!(
        authorization(home.path(), true),
        authorization(home.path(), true)
    );

    assert!(first.is_ok(), "{first:?}");
    assert!(second.is_ok(), "{second:?}");
    // Both logins stand: neither used a refresh token the other used up.
    let kept = credential(home.path()).expect("read").expect("a login");
    assert_eq!(mock.refresh_tokens(), vec![kept.refresh_token]);
}

#[tokio::test]
async fn a_login_that_archestra_ended_says_to_log_in_again() {
    let mock = MockControlPlane::start().await;
    mock.access_tokens_last(0);
    let home = tempfile::tempdir().expect("temp home");
    let logged_in = log_in(&mock, home.path()).await;
    // The person disconnected the program in Archestra.
    reqwest::Client::new()
        .post(format!("{}/api/auth/oauth2/revoke", mock.base_url))
        .body(format!(
            "client_id=archestra-cli&token={}",
            logged_in.refresh_token
        ))
        .send()
        .await
        .expect("revoked");

    let error = authorization(home.path(), false)
        .await
        .expect_err("no token");

    assert!(matches!(error, LoginError::Ended), "{error}");
    let home = tempfile::tempdir().expect("temp home");
    let error = authorization(home.path(), false)
        .await
        .expect_err("no login");
    assert!(matches!(error, LoginError::NotLoggedIn), "{error}");
}

#[tokio::test]
async fn logout_revokes_the_login_in_archestra_and_deletes_it_on_the_device() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");
    log_in(&mock, home.path()).await;

    let outcome = logout_in(home.path()).await.expect("logout");

    assert_eq!(
        outcome,
        LogoutOutcome::LoggedOut {
            url: mock.base_url.clone()
        }
    );
    assert!(mock.refresh_tokens().is_empty());
    assert!(!layout::login_path(home.path()).exists());
    assert_eq!(
        logout_in(home.path()).await.expect("again"),
        LogoutOutcome::NotLoggedIn
    );
}

#[tokio::test]
async fn logout_goes_on_when_archestra_does_not_revoke_the_login() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("temp home");
    log_in(&mock, home.path()).await;
    mock.fail_revocation(StatusCode::SERVICE_UNAVAILABLE);

    let outcome = logout_in(home.path()).await.expect("logout");

    // The device is logged out; the person is told where the login is left.
    assert!(matches!(outcome, LogoutOutcome::LeftInArchestra { .. }));
    assert!(outcome.text().contains("/account/sessions"));
    assert!(!layout::login_path(home.path()).exists());
    assert_eq!(mock.refresh_tokens(), vec![token_pair(1).1]);
}
