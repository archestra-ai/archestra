//! The approval of a run. The program starts a request for the apps the
//! user ticked, and the user approves it in Archestra, on the approval page
//! that the run opens in the browser. Each approved app then has a ticket,
//! which the program works out itself and redeems for the app's plan.
//!
//! A ticket travels in a request body only, never in a URL.

use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use super::plan::{PROGRAM_VERSION, Part, Plan, PlanError};
use super::remote::{Remote, RemoteError};

/// The time between two polls is what Archestra asks for, inside these
/// bounds.
pub const MIN_POLL_INTERVAL: Duration = Duration::from_millis(250);
pub const MAX_POLL_INTERVAL: Duration = Duration::from_secs(10);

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
    /// (revoked on the Connect page): the approval says so, and starts
    /// from its choices.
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

/// A request that waits for the user.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub device_code: String,
    /// The code the user compares with the one in Archestra.
    pub user_code: String,
    /// The approval page, as a path of the deployment.
    pub verification_path: String,
    /// Seconds between two polls.
    pub interval: f64,
    /// The approval starts from the choices of the Connect page run that
    /// the request names. A deployment from before the field never does.
    #[serde(default)]
    pub from_page: bool,
}

impl Started {
    pub fn poll_interval(&self) -> Duration {
        Duration::try_from_secs_f64(self.interval)
            .unwrap_or(MIN_POLL_INTERVAL)
            .clamp(MIN_POLL_INTERVAL, MAX_POLL_INTERVAL)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Pending,
    Approved,
    Denied,
    Expired,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Polled {
    pub status: Status,
    /// The apps an approved request bound.
    #[serde(default)]
    pub clients: Vec<BoundApp>,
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
pub async fn start(
    remote: &Remote,
    apps: &[RequestedApp],
    device_name: &str,
    run: Option<&str>,
    sign_in: bool,
) -> Result<Started, RemoteError> {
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
    }
    let answer = remote.post("/api/client-connections", &body).await?;
    read(remote, answer)
}

pub async fn poll(remote: &Remote, device_code: &str) -> Result<Polled, RemoteError> {
    let answer = remote
        .post(
            "/api/client-connections/poll",
            &json!({ "deviceCode": device_code }),
        )
        .await?;
    read(remote, answer)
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

    #[test]
    fn the_poll_interval_stays_in_bounds() {
        let started = |interval: f64| Started {
            device_code: String::new(),
            user_code: String::new(),
            verification_path: String::new(),
            interval,
            from_page: false,
        };
        assert_eq!(started(2.0).poll_interval(), Duration::from_secs(2));
        assert_eq!(started(0.0).poll_interval(), MIN_POLL_INTERVAL);
        assert_eq!(started(f64::NAN).poll_interval(), MIN_POLL_INTERVAL);
        assert_eq!(started(900.0).poll_interval(), MAX_POLL_INTERVAL);
    }
}
