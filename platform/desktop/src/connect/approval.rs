//! The approval of a run. The program starts a request for the apps the
//! user ticked, and the user approves it in Archestra, on the approval page
//! that the run opens in the browser. The browser comes back to this
//! program's loopback address ([`crate::loopback`]) with a code, which the
//! program exchanges for the request's secret. Each approved app then has a
//! ticket, which the program works out itself and redeems for the app's
//! plan. A setup code of a command copied from Archestra approves the
//! request at its start, with no browser.
//!
//! A ticket travels in a request body only, never in a URL.

use serde::Deserialize;
use serde_json::{Value, json};

use super::plan::{PROGRAM_VERSION, Part, Plan, PlanError};
use super::remote::{Remote, RemoteError};

/// One app of a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestedApp {
    pub client_id: String,
    pub mode: Mode,
    /// The setup of the receipt, when it is of this deployment.
    pub previous_setup_id: Option<String>,
    /// The parts the approval starts the app without. Sent only where the
    /// manifest's `startFields` lists `exclude`: the body is strict.
    pub exclude: Option<Vec<Part>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Not connected here.
    New,
    /// Connected here: the approval starts from the choices of that setup.
    Update,
    /// A setup that this computer kept and the deployment no longer gives
    /// (revoked, or what it gave is gone, as a deleted provider key): the
    /// new one starts from its choices.
    Current,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Update => "update",
            Self::Current => "current",
        }
    }
}

/// A request that waits for the person in the browser.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    /// The program's half of the request's secret: it goes with the code
    /// that the browser brings back to the exchange.
    pub exchange_key: String,
    /// The approval page, as a path of the deployment.
    pub verification_path: String,
    /// When the deployment drops the request.
    #[serde(default)]
    pub expires_at: Option<String>,
    /// The approval starts from the choices of the Connect page run that
    /// the request names. A deployment from before the field never does.
    #[serde(default)]
    pub from_page: bool,
}

/// An approved request: its secret, which every later step uses (the
/// tickets of the apps, the grant, a reissue), and the apps it bound.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approved {
    pub device_code: String,
    /// The apps the approval bound.
    #[serde(default)]
    pub clients: Vec<BoundApp>,
    /// The approval started from the choices of the Connect page run.
    #[serde(skip)]
    pub from_page: bool,
}

/// What a start answered.
#[derive(Debug, Clone)]
pub enum Begun {
    /// The person approves in the browser, which comes back to the
    /// loopback address.
    Waiting(Started),
    /// The setup code of a command copied from Archestra was the approval.
    Approved(Approved),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundApp {
    pub client_id: String,
}

/// The system of this computer, as the deployment names it.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    }
}

/// Takes the connect run of a link or a download ([`crate::links`]): once,
/// and before the approval starts. The app that the run is for.
pub async fn take_run(remote: &Remote, run: &str) -> Result<String, RemoteError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Taken {
        client_id: String,
    }
    let answer = remote
        .post("/api/client-connections/runs/take", &json!({ "run": run }))
        .await?;
    read::<Taken>(remote, answer).map(|taken| taken.client_id)
}

/// Starts a request for `apps`. `run`: a connect run that this program
/// took ([`take_run`]); a deployment that knows runs then lets the page
/// follow the approval. Only a taken run is sent: the body is strict.
/// `sign_in`: the approval is this program's sign-in, and the deployment
/// builds each app's setup; sent only to a deployment with the CLI grant.
/// `loopback`: where the browser comes back to. `setup_code`: from a
/// command copied from Archestra, with `sign_in` only: the deployment
/// approves the request at once.
pub async fn start(
    remote: &Remote,
    apps: &[RequestedApp],
    device_name: &str,
    run: Option<&str>,
    sign_in: bool,
    loopback: &crate::loopback::Loopback,
    setup_code: Option<&str>,
) -> Result<Begun, RemoteError> {
    let clients: Vec<Value> = apps
        .iter()
        .map(|app| {
            let mut client = json!({ "clientId": app.client_id, "mode": app.mode.name() });
            if let Some(setup_id) = &app.previous_setup_id {
                client["previousSetupId"] = json!(setup_id);
            }
            if let Some(exclude) = &app.exclude {
                let names: Vec<&str> = exclude.iter().map(|part| part.name()).collect();
                client["exclude"] = json!(names);
            }
            client
        })
        .collect();
    let mut body = json!({
        "clients": clients,
        "platform": platform(),
        "programVersion": PROGRAM_VERSION,
    });
    let device_name: String = device_name.trim().chars().take(64).collect();
    if !device_name.is_empty() {
        body["deviceName"] = json!(device_name);
    }
    if let Some(run) = run {
        body["run"] = json!(run);
    }
    if sign_in {
        body["signIn"] = json!(true);
        if let Some(setup_code) = setup_code {
            body["setupCode"] = json!(setup_code);
        }
    }
    loopback.add_start_fields(&mut body);
    let answer = remote.post("/api/client-connections", &body).await?;
    if answer.get("status").and_then(Value::as_str) == Some("approved") {
        return read(remote, answer).map(Begun::Approved);
    }
    read(remote, answer).map(Begun::Waiting)
}

/// Exchanges the code that the browser brought back for the request's
/// secret. A code works one time.
pub async fn exchange(
    remote: &Remote,
    started: &Started,
    code: &str,
    verifier: &str,
) -> Result<Approved, RemoteError> {
    let answer = remote
        .post(
            "/api/client-connections/token",
            &json!({
                "code": code,
                "codeVerifier": verifier,
                "exchangeKey": started.exchange_key,
            }),
        )
        .await?;
    read::<Approved>(remote, answer).map(|approved| Approved {
        from_page: started.from_page,
        ..approved
    })
}

/// The ticket of one app of a request:
/// `archestra_con_` + base64url(sha256("archestra-connect-ticket-v1\n" +
/// device code + "\n" + app id)). It does not reveal the device code, and
/// one app's ticket does not reveal another's.
pub fn ticket(device_code: &str, client_id: &str) -> String {
    let text = format!("archestra-connect-ticket-v1\n{device_code}\n{client_id}");
    let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, text.as_bytes());
    format!(
        "archestra_con_{}",
        super::base64::encode_url(digest.as_ref())
    )
}

/// Why an app's plan did not come.
#[derive(Debug, thiserror::Error)]
pub enum PlanFetchError {
    #[error(transparent)]
    Remote(#[from] RemoteError),
    /// The plan came, and this program cannot use it. `revoke_token`: what
    /// to report the run as failed with, when the answer had one.
    #[error("{source}")]
    Refused {
        #[source]
        source: PlanError,
        revoke_token: Option<String>,
    },
}

/// Redeems a ticket for the app's plan. A ticket works one time.
/// `grant_token`: a `connect` token of the CLI grant that the approval was
/// redeemed for; the plan's token is then the grant's marker of the setup
/// ([`crate::grant::marker`]). `app_version`: the app's version, as this
/// computer has it.
pub async fn plan(
    remote: &Remote,
    ticket: &str,
    grant_token: Option<&str>,
    app_version: Option<&str>,
) -> Result<Plan, PlanFetchError> {
    let mut body = json!({ "ticket": ticket, "programVersion": PROGRAM_VERSION });
    if let Some(token) = grant_token {
        body["token"] = json!(token);
    }
    if let Some(version) = app_version {
        body["appVersion"] = json!(version);
    }
    let answer = remote.post("/api/client-connections/plan", &body).await?;
    read_plan(answer, grant_token.is_some())
}

/// What the deployment said to the ask for a setup's fresh plan.
#[derive(Debug)]
pub enum Fresh {
    /// The plan of the same setup, with what the deployment offers today.
    /// Its `revoke_token` is the setup's token from now on: the one that
    /// was sent no longer works. `from_page`: the plan follows a Connect
    /// page run that chose its parts, so it is applied whole.
    Plan { plan: Box<Plan>, from_page: bool },
    /// The deployment no longer gives this setup (revoked, not known, or
    /// not for this person any more): the client is first time, and needs
    /// the approval.
    FirstTime,
}

/// The setups the deployment built for a signed-in program, with no
/// approval: one per app it could set up, and why it left out the others.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    pub setups: Vec<PreparedSetup>,
    pub refused: Vec<RefusedApp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedSetup {
    pub client_id: String,
    pub setup_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefusedApp {
    pub client_id: String,
    pub reason: String,
}

/// Asks the deployment to build the setup of each of `apps` for this
/// computer's sign-in, with no approval: from the Connect page's choices of
/// `run`, else the app's earlier setup, else the page's defaults. Each
/// setup's plan then comes from [`refresh`] with its marker token.
pub async fn prepare(
    remote: &Remote,
    apps: &[RequestedApp],
    device_name: &str,
    run: Option<&str>,
) -> Result<Prepared, RemoteError> {
    let token = remote.connect_token().await?;
    let clients: Vec<Value> = apps
        .iter()
        .map(|app| {
            let mut client = json!({ "clientId": app.client_id, "mode": app.mode.name() });
            if let Some(setup_id) = &app.previous_setup_id {
                client["previousSetupId"] = json!(setup_id);
            }
            // The parts asked for: the deployment builds the setup with the
            // others, adding a part the earlier setup did not have.
            if let Some(exclude) = &app.exclude {
                let names: Vec<&str> = exclude.iter().map(|part| part.name()).collect();
                client["exclude"] = json!(names);
            }
            client
        })
        .collect();
    let mut body = json!({
        "token": token,
        "clients": clients,
        "platform": platform(),
        "programVersion": PROGRAM_VERSION,
    });
    let device_name: String = device_name.trim().chars().take(64).collect();
    if !device_name.is_empty() {
        body["deviceName"] = json!(device_name);
    }
    if let Some(run) = run {
        body["run"] = json!(run);
    }
    let answer = remote
        .post_signed_in("/api/client-connections/setups", body)
        .await?;
    read(remote, answer)
}

/// Asks for the fresh plan of a setup with the setup's token: a client
/// that the deployment remembers connects again with no approval. `run`: a
/// connect run that this program took, so that the page follows the
/// connect. Call it under the lock of the app, with the token as the file
/// has it then: of two asks at once with one token, one is refused.
pub async fn refresh(
    remote: &Remote,
    token: &str,
    run: Option<&str>,
    app_version: Option<&str>,
) -> Result<Fresh, PlanFetchError> {
    let (sent, setup_id) = match remote.credential(token).await {
        Ok(credential) => credential,
        // Signed out: the approval signs in again.
        Err(RemoteError::SignedOut { .. }) => return Ok(Fresh::FirstTime),
        Err(error) => return Err(error.into()),
    };
    let mut body = json!({ "token": sent, "programVersion": PROGRAM_VERSION });
    if let Some(setup_id) = &setup_id {
        body["setupId"] = json!(setup_id);
    }
    if let Some(run) = run {
        body["run"] = json!(run);
    }
    if let Some(version) = app_version {
        body["appVersion"] = json!(version);
    }
    // A setup of the sign-in sends the sign-in's token.
    let sent = if setup_id.is_some() {
        remote
            .post_signed_in("/api/client-connections/refresh", body)
            .await
    } else {
        remote.post("/api/client-connections/refresh", &body).await
    };
    let answer = match sent {
        Ok(answer) => answer,
        Err(error) if matches!(error.status(), Some(404 | 410)) => return Ok(Fresh::FirstTime),
        // The sign-in was ended in Archestra: the approval signs in again.
        Err(RemoteError::SignedOut { .. }) => return Ok(Fresh::FirstTime),
        Err(error) => return Err(error.into()),
    };
    // A deployment from before the field never follows a page's choices.
    let from_page = answer.get("fromPage").and_then(Value::as_bool) == Some(true);
    read_plan(answer, setup_id.is_some()).map(|plan| Fresh::Plan {
        plan: Box::new(plan),
        from_page,
    })
}

/// The plan of an answer. `of_grant`: its token is a `connect` token of
/// the CLI grant, which ends in minutes: the plan keeps the setup's marker
/// in its place.
fn read_plan(answer: Value, of_grant: bool) -> Result<Plan, PlanFetchError> {
    let plan = answer.get("plan").cloned().unwrap_or(Value::Null);
    let setup_id = plan.get("setupId").and_then(Value::as_str);
    let revoke_token = match (of_grant, setup_id) {
        (true, Some(setup_id)) => Some(crate::grant::marker(setup_id)),
        (true, None) => None,
        // A setup's own token goes into the credential store of the system
        // at once: the receipt and the journal keep what names it there.
        (false, _) => plan
            .get("revokeToken")
            .and_then(Value::as_str)
            .map(|token| crate::grant::keep_token(setup_id.unwrap_or_default(), token)),
    };
    let mut plan = Plan::from_value(plan).map_err(|source| PlanFetchError::Refused {
        source,
        revoke_token: revoke_token.clone(),
    })?;
    if let Some(token) = revoke_token {
        plan.revoke_token = token;
    }
    Ok(plan)
}

/// Gives an approved app's ticket ten more minutes, up to an hour after the
/// approval. For a run with many apps, or a slow one.
pub async fn reissue(
    remote: &Remote,
    device_code: &str,
    client_id: &str,
) -> Result<(), RemoteError> {
    remote
        .post(
            "/api/client-connections/reissue",
            &json!({ "deviceCode": device_code, "clientId": client_id }),
        )
        .await
        .map(|_| ())
}

fn read<T: serde::de::DeserializeOwned>(remote: &Remote, answer: Value) -> Result<T, RemoteError> {
    serde_json::from_value(answer).map_err(|error| RemoteError::Unreadable {
        base_url: remote.base_url().to_owned(),
        reason: error.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ticket_is_the_one_the_deployment_works_out() {
        // The vector both sides test.
        assert_eq!(
            ticket(&"A".repeat(43), "claude-code"),
            "archestra_con_1iyqsr5SQwBt0-zdpoc_49t6zG8MJJyoMtC5VmHhs9c"
        );
        assert_ne!(
            ticket(&"A".repeat(43), "codex"),
            ticket(&"A".repeat(43), "claude-code")
        );
    }

    /// A server that answers each start with `answer`, and keeps its body.
    async fn deployment(answer: Value) -> (Remote, std::sync::Arc<std::sync::Mutex<Vec<Value>>>) {
        use axum::{Json, Router, routing::post};
        let bodies = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let kept = std::sync::Arc::clone(&bodies);
        let app = Router::new().route(
            "/api/client-connections",
            post(move |Json(body): Json<Value>| {
                let kept = std::sync::Arc::clone(&kept);
                let answer = answer.clone();
                async move {
                    kept.lock().unwrap().push(body);
                    Json(answer)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (Remote::new(&url).expect("an address"), bodies)
    }

    fn app() -> RequestedApp {
        RequestedApp {
            client_id: "claude-code".to_owned(),
            mode: Mode::New,
            previous_setup_id: None,
            exclude: None,
        }
    }

    #[tokio::test]
    async fn a_start_names_the_loopback_and_waits_for_the_browser() {
        let (remote, bodies) = deployment(json!({
            "id": "r1",
            "exchangeKey": "half",
            "verificationPath": "/connection?connectRequest=r1",
            "expiresAt": "2099-01-01T00:00:00.000Z",
        }))
        .await;
        let loopback = crate::loopback::Loopback::bind().await.unwrap();
        let begun = start(
            &remote,
            &[app()],
            "laptop",
            None,
            false,
            &loopback,
            Some("setup"),
        )
        .await
        .expect("starts");
        let Begun::Waiting(started) = begun else {
            panic!("waits for the browser");
        };
        assert_eq!(started.exchange_key, "half");
        let body = bodies.lock().unwrap()[0].clone();
        assert_eq!(body["redirectUri"], json!(loopback.redirect_uri()));
        assert_eq!(body["codeChallenge"], json!(loopback.challenge()));
        assert_eq!(body["state"], json!(loopback.state()));
        // A setup code goes only with a sign-in.
        assert!(body.get("setupCode").is_none());
    }

    #[tokio::test]
    async fn a_setup_code_of_a_sign_in_is_the_approval() {
        let (remote, bodies) = deployment(json!({
            "status": "approved",
            "deviceCode": "secret",
            "clients": [{ "clientId": "claude-code", "expiresAt": "2099-01-01T00:00:00.000Z" }],
        }))
        .await;
        let loopback = crate::loopback::Loopback::bind().await.unwrap();
        let begun = start(
            &remote,
            &[app()],
            "laptop",
            None,
            true,
            &loopback,
            Some("setup"),
        )
        .await
        .expect("starts");
        let Begun::Approved(approved) = begun else {
            panic!("approved at once");
        };
        assert_eq!(approved.device_code, "secret");
        assert_eq!(approved.clients[0].client_id, "claude-code");
        let body = bodies.lock().unwrap()[0].clone();
        assert_eq!(body["setupCode"], json!("setup"));
        assert_eq!(body["signIn"], json!(true));
    }
}
