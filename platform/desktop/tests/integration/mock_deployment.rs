//! A deployment of Archestra for the tests of `archestra connect` and
//! `archestra disconnect`: the routes the program calls, on this computer.
//! It runs on a thread of its own, so a test can be plain (not async) code,
//! as the commands are.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use archestra_desktop::connect::approval;

use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};

struct Inner {
    /// The tokens the program asked to revoke, in order.
    revokes: Vec<String>,
    /// The status every revoke gets. None: 204.
    revoke_status: Option<StatusCode>,
    /// The body of `/v1/health`.
    health: String,
    /// The query of each health request.
    health_queries: Vec<String>,
    /// The managed instructions. None: the organization has none.
    instructions: Option<String>,
    /// The `Authorization` header of each request for the instructions.
    instruction_requests: Vec<String>,
    /// What the manifest route answers. None: as a deployment from before
    /// `archestra connect`, see `before_the_program`.
    manifest: Option<Value>,
    /// With no manifest: the deployment is from before it served the
    /// program too, so the path is no route at all (404). Otherwise the
    /// path matches its download route, which refuses the name (400).
    before_the_program: bool,
    /// The body of each request that started an approval, with no
    /// loopback fields (`loopbacks` has them).
    starts: Vec<Value>,
    /// The body of each request for setups of a signed-in computer, with no
    /// token.
    prepares: Vec<Value>,
    /// Why the deployment makes no setup for a signed-in computer.
    prepare_refusal: Option<String>,
    /// A deployment of before: it leaves an app whose setup ended out of
    /// its answer, with no reason.
    leaves_out_ended: bool,
    /// The `redirectUri`, `codeChallenge` and `state` of each start.
    loopbacks: Vec<(String, String, String)>,
    /// How long the browser takes to come back with the decision.
    decision_delay: std::time::Duration,
    /// `approved`, `denied` or `expired`.
    decision: String,
    /// What the token exchange answers instead of the secret.
    exchange_refusal: Option<StatusCode>,
    /// The body of each token exchange.
    exchanges: Vec<Value>,
    /// The apps an approval binds. None: every app of the request.
    bound: Option<Vec<String>>,
    /// The plan of each app.
    plans: BTreeMap<String, Value>,
    /// The apps whose ticket was redeemed, in order, of every request.
    redeemed: Vec<String>,
    /// The apps of the last request whose ticket is used.
    used_tickets: BTreeSet<String>,
    /// The apps whose ticket ran out: it works again after a reissue.
    expired_tickets: BTreeSet<String>,
    reissues: Vec<String>,
    /// The token and the outcome of each reported result.
    results: Vec<(String, String)>,
    /// The body of each reported result, as it came.
    result_bodies: Vec<Value>,
    /// The result route answers 400 to a body with more than the token and
    /// the outcome, as a strict body of before would.
    refuses_result_details: bool,
    /// The other addresses this deployment serves.
    own_origins: Vec<String>,
    /// The file of the program this deployment serves.
    program: Option<Vec<u8>>,
    /// The query of each request for an icon, which a program of before
    /// asked for: this one asks for none.
    icon_requests: Vec<String>,
    /// The connect runs of the Connect page: what the take of each answers
    /// (the app, or a refusal). A run given once answers 409 after.
    runs: BTreeMap<String, Result<String, (StatusCode, String)>>,
    /// The run of each take, in order.
    takes: Vec<String>,
    /// The runs that a take gave to the program: the only ones that a
    /// start may name. The body is strict, as the server's.
    given: BTreeSet<String>,
    /// A deployment of before: no run routes, and a start that names a run
    /// is refused.
    no_runs: bool,
    /// The setups that the deployment keeps, by the token of each: the
    /// app, and the id of the setup. A fresh plan gives a setup a new
    /// token, and the one before it is gone.
    kept: BTreeMap<String, (String, String)>,
    /// The ids of the setups that were asked for without the skills.
    without_skills: BTreeSet<String>,
    /// How many fresh plans were given: each new token ends with it.
    fresh_plans: u32,
    /// The body of each ask for a fresh plan, in order.
    refreshes: Vec<Value>,
    /// What the next asks for a fresh plan answer, in order, instead of
    /// the plan. With none left: the plan.
    refresh_answers: std::collections::VecDeque<(StatusCode, String)>,
    /// How often the program redeemed an approval for the CLI grant.
    grant_redeems: u32,
    /// The body of each registration of this device with the grant.
    device_links: Vec<Value>,
    /// What the check says of each setup it knows: `null` (it works) or why
    /// it ended.
    setup_checks: BTreeMap<String, Value>,
    /// The check answers this status instead.
    setup_check_status: Option<StatusCode>,
    /// The setups of each check, in order.
    checked_setups: Vec<Value>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            revokes: Vec::new(),
            revoke_status: None,
            health: r#"{"status":"ok","mcp":"ok","llm":"ok"}"#.to_owned(),
            health_queries: Vec::new(),
            instructions: None,
            instruction_requests: Vec::new(),
            manifest: None,
            before_the_program: false,
            starts: Vec::new(),
            prepares: Vec::new(),
            prepare_refusal: None,
            leaves_out_ended: false,
            loopbacks: Vec::new(),
            decision_delay: std::time::Duration::ZERO,
            decision: "approved".to_owned(),
            exchange_refusal: None,
            exchanges: Vec::new(),
            bound: None,
            plans: BTreeMap::new(),
            redeemed: Vec::new(),
            used_tickets: BTreeSet::new(),
            expired_tickets: BTreeSet::new(),
            reissues: Vec::new(),
            results: Vec::new(),
            result_bodies: Vec::new(),
            refuses_result_details: false,
            own_origins: Vec::new(),
            program: None,
            icon_requests: Vec::new(),
            runs: BTreeMap::new(),
            takes: Vec::new(),
            given: BTreeSet::new(),
            no_runs: false,
            kept: BTreeMap::new(),
            without_skills: BTreeSet::new(),
            fresh_plans: 0,
            refreshes: Vec::new(),
            refresh_answers: std::collections::VecDeque::new(),
            grant_redeems: 0,
            device_links: Vec::new(),
            setup_checks: BTreeMap::new(),
            setup_check_status: None,
            checked_setups: Vec::new(),
        }
    }
}

type Shared = Arc<Mutex<Inner>>;

pub struct MockDeployment {
    /// `http://127.0.0.1:<port>`: an address the program accepts.
    pub base_url: String,
    inner: Shared,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MockDeployment {
    pub fn start() -> Self {
        let inner = Shared::default();
        let app = Router::new()
            .route("/api/client-connections/revoke", post(revoke))
            .route("/api/archestra-cli/connect-manifest", get(manifest))
            .route("/api/archestra-cli/known-origins", post(known_origins))
            .route("/api/archestra-cli/icon", get(icon))
            .route("/api/archestra-cli/{target}", get(program))
            .route("/api/archestra-cli/{target}/info", get(program_info))
            .route("/api/client-connections", post(start))
            .route("/api/client-connections/runs/take", post(take))
            .route("/api/client-connections/token", post(token))
            .route("/api/client-connections/plan", post(plan))
            .route("/api/client-connections/reissue", post(reissue))
            .route("/api/client-connections/refresh", post(refresh))
            .route("/api/client-connections/result", post(result))
            .route("/api/client-connections/grant", post(grant))
            .route("/api/client-connections/setups", post(prepare))
            .route("/api/client-connections/setups/check", post(check_setups))
            .route("/api/auth/oauth2/token", post(connect_token))
            .route("/api/desktop-devices/grant", post(device_link))
            .route("/v1/health", get(health))
            .route("/v1/connection-instructions", get(instructions))
            .with_state(Arc::clone(&inner));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let address = listener.local_addr().expect("address");
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let thread = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime");
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).expect("listener");
                axum::serve(listener, app)
                    .with_graceful_shutdown(async move {
                        let _ = stopped.await;
                    })
                    .await
                    .expect("the mock serves");
            });
        });
        Self {
            base_url: format!("http://{address}"),
            inner,
            stop: Some(stop),
            thread: Some(thread),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().expect("the mock state")
    }

    /// What the check says of a setup from now on: `null`, or why it ended.
    pub fn check_says(&self, setup_id: &str, ended: Value) {
        self.lock().setup_checks.insert(setup_id.to_owned(), ended);
    }

    /// Every check of the setups from now on gets this status.
    pub fn refuse_setup_checks(&self, status: Option<StatusCode>) {
        self.lock().setup_check_status = status;
    }

    /// The setups of each check, in order.
    pub fn checked_setups(&self) -> Vec<Value> {
        self.lock().checked_setups.clone()
    }

    /// Every revoke from now on gets this status. None: 204 again.
    pub fn answer_revokes_with(&self, status: Option<StatusCode>) {
        self.lock().revoke_status = status;
    }

    /// The tokens the program asked to revoke, with any answer.
    pub fn revokes(&self) -> Vec<String> {
        self.lock().revokes.clone()
    }

    /// What `/v1/health` answers from now on (JSON text).
    #[cfg(unix)]
    pub fn set_health(&self, body: &str) {
        self.lock().health = body.to_owned();
    }

    /// The query of each health request.
    #[cfg(unix)]
    pub fn health_queries(&self) -> Vec<String> {
        self.lock().health_queries.clone()
    }

    /// The managed instructions of the organization.
    #[cfg(unix)]
    pub fn set_instructions(&self, text: Option<&str>) {
        self.lock().instructions = text.map(str::to_owned);
    }

    /// The `Authorization` header of each request for the instructions.
    #[cfg(unix)]
    pub fn instruction_requests(&self) -> Vec<String> {
        self.lock().instruction_requests.clone()
    }

    /// The deployment offers `archestra connect` with these apps.
    pub fn set_manifest(&self, manifest: Value) {
        self.lock().manifest = Some(manifest);
    }

    /// The deployment is from before `archestra connect`: with
    /// `before_the_program` it does not serve the program either.
    pub fn set_no_manifest(&self, before_the_program: bool) {
        let mut inner = self.lock();
        inner.manifest = None;
        inner.before_the_program = before_the_program;
    }

    /// The plan an approval of the app gives.
    pub fn set_plan(&self, client_id: &str, plan: Value) {
        self.lock().plans.insert(client_id.to_owned(), plan);
    }

    /// The plan an approval of the app gives now.
    pub fn plan(&self, client_id: &str) -> Option<Value> {
        self.lock().plans.get(client_id).cloned()
    }

    /// What the person decides in the browser: `approved`, `denied` or
    /// `expired` (no answer comes, and the request has expired), after
    /// `steps` short waits.
    pub fn decide(&self, decision: &str, steps: u32) {
        let mut inner = self.lock();
        inner.decision = decision.to_owned();
        inner.decision_delay = std::time::Duration::from_millis(50) * steps;
    }

    /// The token exchange answers this status.
    pub fn refuse_exchange(&self, status: StatusCode) {
        self.lock().exchange_refusal = Some(status);
    }

    /// The `redirectUri`, `codeChallenge` and `state` of each start.
    pub fn loopbacks(&self) -> Vec<(String, String, String)> {
        self.lock().loopbacks.clone()
    }

    /// How often the program redeemed an approval for the CLI grant.
    pub fn grant_redeems(&self) -> u32 {
        self.lock().grant_redeems
    }

    /// The body of each registration of this device with the grant.
    pub fn device_links(&self) -> Vec<Value> {
        self.lock().device_links.clone()
    }

    /// The body of each token exchange.
    pub fn exchanges(&self) -> Vec<Value> {
        self.lock().exchanges.clone()
    }

    /// The approval binds these apps only: the person took the others off.
    pub fn bind_only(&self, client_ids: &[&str]) {
        self.lock().bound = Some(client_ids.iter().map(|id| (*id).to_owned()).collect());
    }

    /// The ticket of the app ran out: it works after a reissue.
    pub fn expire_ticket(&self, client_id: &str) {
        self.lock().expired_tickets.insert(client_id.to_owned());
    }

    /// The deployment also serves these addresses.
    pub fn serve_also(&self, origins: &[&str]) {
        self.lock().own_origins = origins.iter().map(|origin| (*origin).to_owned()).collect();
    }

    /// The deployment serves this file as the program, for every system.
    #[cfg(unix)]
    pub fn serve_program(&self, file: &[u8]) {
        self.lock().program = Some(file.to_vec());
    }

    /// The query of each request for an icon, in order.
    pub fn icon_requests(&self) -> Vec<String> {
        self.lock().icon_requests.clone()
    }

    /// The deployment makes no setup for a signed-in computer from now on.
    pub fn refuse_prepares(&self, reason: &str) {
        self.lock().prepare_refusal = Some(reason.to_owned());
    }

    /// The deployment is of before: it leaves an app whose setup ended out
    /// of its answer, with no reason.
    pub fn leave_out_ended(&self) {
        self.lock().leaves_out_ended = true;
    }

    /// The deployment still has the setup.
    #[cfg(target_os = "macos")]
    pub fn keeps_setup(&self, setup_id: &str) -> bool {
        self.lock().kept.values().any(|(_, id)| id == setup_id)
    }

    /// The body of each request for setups of a signed-in computer.
    pub fn prepares(&self) -> Vec<Value> {
        self.lock().prepares.clone()
    }

    /// The body of each request that started an approval.
    pub fn starts(&self) -> Vec<Value> {
        self.lock().starts.clone()
    }

    /// The apps whose plan the program got, in order.
    pub fn redeemed(&self) -> Vec<String> {
        self.lock().redeemed.clone()
    }

    pub fn reissues(&self) -> Vec<String> {
        self.lock().reissues.clone()
    }

    /// The token and the outcome of each reported result.
    pub fn results(&self) -> Vec<(String, String)> {
        self.lock().results.clone()
    }

    /// The body of each reported result.
    pub fn result_bodies(&self) -> Vec<Value> {
        self.lock().result_bodies.clone()
    }

    pub fn refuse_result_details(&self) {
        self.lock().refuses_result_details = true;
    }

    /// The Connect page made this run for the app.
    pub fn offer_run(&self, run: &str, client_id: &str) {
        self.lock()
            .runs
            .insert(run.to_owned(), Ok(client_id.to_owned()));
    }

    /// The take of this run gets this answer.
    pub fn refuse_run(&self, run: &str, status: StatusCode, message: &str) {
        self.lock()
            .runs
            .insert(run.to_owned(), Err((status, message.to_owned())));
    }

    /// Another program took this run already.
    pub fn give_run_away(&self, run: &str) {
        self.lock().given.insert(run.to_owned());
    }

    /// A deployment of before connect runs.
    pub fn without_runs(&self) {
        self.lock().no_runs = true;
    }

    /// The run of each take, in order.
    pub fn takes(&self) -> Vec<String> {
        self.lock().takes.clone()
    }

    /// The body of each ask for a setup's fresh plan, in order.
    pub fn refreshes(&self) -> Vec<Value> {
        self.lock().refreshes.clone()
    }

    /// The next ask for a fresh plan gets this answer instead of the plan.
    pub fn answer_refresh_with(&self, status: StatusCode, message: &str) {
        self.lock()
            .refresh_answers
            .push_back((status, message.to_owned()));
    }

    /// The tokens that give a fresh plan now.
    pub fn kept_tokens(&self) -> Vec<String> {
        self.lock().kept.keys().cloned().collect()
    }
}

/// Does the manifest of the mock say that it keeps setups (`setupRefresh`)?
fn keeps_setups(inner: &Inner) -> bool {
    inner
        .manifest
        .as_ref()
        .is_some_and(|manifest| manifest["setupRefresh"] == json!(true))
}

/// The secret of every request of the mock, which the token exchange
/// gives.
pub const DEVICE_CODE: &str = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
/// The program's half of the secret, from the start.
pub const EXCHANGE_KEY: &str = "KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK";
/// The one-time code the browser brings back.
pub const AUTH_CODE: &str = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
/// The approval page.
pub const APPROVAL_PATH: &str = "/connection/approve?request=r1";

impl Drop for MockDeployment {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": { "message": message } }))).into_response()
}

async fn revoke(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    let token = body["token"].as_str().unwrap_or_default().to_owned();
    inner.revokes.push(token.clone());
    if inner.revoke_status.is_none() {
        let of_grant = body["setupId"].as_str().map(kept_for_the_grant);
        inner.kept.remove(&of_grant.unwrap_or(token));
    }
    match inner.revoke_status {
        None => StatusCode::NO_CONTENT.into_response(),
        Some(status) => error(status, "The mock refused the revoke."),
    }
}

async fn health(State(inner): State<Shared>, RawQuery(query): RawQuery) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    inner.health_queries.push(query.unwrap_or_default());
    (
        [(header::CONTENT_TYPE, "application/json")],
        inner.health.clone(),
    )
        .into_response()
}

async fn instructions(State(inner): State<Shared>, headers: HeaderMap) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    inner.instruction_requests.push(authorization);
    Json(json!({ "instructions": inner.instructions })).into_response()
}

async fn manifest(State(inner): State<Shared>) -> Response {
    let inner = inner.lock().expect("the mock state");
    match &inner.manifest {
        Some(manifest) => Json(manifest.clone()).into_response(),
        None if inner.before_the_program => error(StatusCode::NOT_FOUND, "Route not found"),
        None => error(
            StatusCode::BAD_REQUEST,
            "params/target Invalid string: must match pattern /^(darwin|linux|windows)-(arm64|aarch64|x86_64|amd64)$/i",
        ),
    }
}

async fn icon(State(inner): State<Shared>, RawQuery(query): RawQuery) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    inner.icon_requests.push(query.unwrap_or_default());
    error(StatusCode::NOT_FOUND, "No icon")
}

async fn program(State(inner): State<Shared>) -> Response {
    match &inner.lock().expect("the mock state").program {
        Some(file) => file.clone().into_response(),
        None => error(StatusCode::NOT_FOUND, "No program for this system"),
    }
}

/// The program that the deployment serves, for an update: what its manifest
/// names, as the server takes both from the same file.
async fn program_info(State(inner): State<Shared>) -> Response {
    let inner = inner.lock().expect("the mock state");
    let manifest = inner.manifest.as_ref();
    match manifest.and_then(|manifest| manifest["programSha256"].as_str()) {
        Some(sha256) => Json(json!({
            "version": manifest.and_then(|manifest| manifest["programVersion"].as_str()),
            "sha256": sha256,
            "auto_update": false,
        }))
        .into_response(),
        None => error(StatusCode::NOT_FOUND, "No program for this system"),
    }
}

async fn known_origins(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let inner = inner.lock().expect("the mock state");
    let known: Vec<&Value> = body["origins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|origin| {
            origin
                .as_str()
                .is_some_and(|origin| inner.own_origins.iter().any(|own| own == origin))
        })
        .collect();
    Json(json!({ "known": known })).into_response()
}

/// `POST /api/client-connections/runs/take`, as the server answers it.
async fn take(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    if inner.no_runs {
        return error(StatusCode::NOT_FOUND, "Route not found");
    }
    let run = body["run"].as_str().unwrap_or_default().to_owned();
    inner.takes.push(run.clone());
    if !archestra_desktop::links::is_run_id(&run) {
        return error(StatusCode::BAD_REQUEST, "Invalid request body");
    }
    if inner.given.contains(&run) {
        return error(StatusCode::CONFLICT, "This connect run was already taken.");
    }
    match inner.runs.get(&run).cloned() {
        None => error(StatusCode::NOT_FOUND, "Unknown connect run."),
        Some(Err((status, message))) => error(status, &message),
        Some(Ok(client_id)) => {
            inner.given.insert(run);
            Json(json!({ "clientId": client_id })).into_response()
        }
    }
}

async fn start(State(inner): State<Shared>, Json(mut body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    // A strict body: a run only after a take gave it, and none at all on a
    // deployment of before.
    if let Some(run) = body.get("run") {
        let given = run.as_str().is_some_and(|run| inner.given.contains(run));
        if inner.no_runs || !given {
            return error(StatusCode::BAD_REQUEST, "Unknown field in the body: run");
        }
    }
    let field = |body: &mut Value, name: &str| {
        body.as_object_mut()
            .and_then(|fields| fields.remove(name))
            .and_then(|value| value.as_str().map(str::to_owned))
    };
    let (Some(redirect_uri), Some(challenge), Some(state)) = (
        field(&mut body, "redirectUri"),
        field(&mut body, "codeChallenge"),
        field(&mut body, "state"),
    ) else {
        return error(StatusCode::BAD_REQUEST, "The loopback fields are missing");
    };
    // A run that the deployment gave is the page's, which chose the parts:
    // the approval starts from them.
    let from_page = body.get("run").is_some();
    inner.starts.push(body);
    inner
        .loopbacks
        .push((redirect_uri.clone(), challenge, state.clone()));
    inner.used_tickets.clear();
    // The browser of the person comes back to the program.
    let back = match inner.decision.as_str() {
        "approved" => Some(format!("{redirect_uri}?code={AUTH_CODE}&state={state}")),
        "denied" => Some(format!("{redirect_uri}?error=access_denied&state={state}")),
        _ => None,
    };
    let expires_at = if back.is_some() {
        "2099-01-01T00:00:00.000Z"
    } else {
        "2000-01-01T00:00:00.000Z"
    };
    if let Some(back) = back {
        let delay = inner.decision_delay;
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = reqwest::get(&back).await;
        });
    }
    Json(json!({
        "id": "r1",
        "exchangeKey": EXCHANGE_KEY,
        "verificationPath": APPROVAL_PATH,
        "expiresAt": expires_at,
        "fromPage": from_page,
    }))
    .into_response()
}

/// `POST /api/client-connections/token`: the code, with the verifier of
/// the challenge of the last start, and the program's half of the secret.
async fn token(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    inner.exchanges.push(body.clone());
    if let Some(status) = inner.exchange_refusal {
        return error(status, "Busy");
    }
    let challenge = inner
        .loopbacks
        .last()
        .map(|(_, challenge, _)| challenge.clone());
    let verifier = body["codeVerifier"].as_str().unwrap_or_default();
    if body["code"] != json!(AUTH_CODE)
        || body["exchangeKey"] != json!(EXCHANGE_KEY)
        || challenge.as_deref() != Some(approval_challenge(verifier).as_str())
    {
        return error(
            StatusCode::BAD_REQUEST,
            "This sign-in expired or was already used.",
        );
    }
    Json(json!({
        "status": "approved",
        "deviceCode": DEVICE_CODE,
        "clients": bound_clients(&inner),
    }))
    .into_response()
}

fn approval_challenge(verifier: &str) -> String {
    archestra_desktop::loopback::challenge_of(verifier)
}

/// The apps an approval bound, as the server answers them.
fn bound_clients(inner: &Inner) -> Vec<Value> {
    bound_apps(inner)
        .into_iter()
        .map(|id| json!({ "clientId": id, "expiresAt": "2099-01-01T00:00:00.000Z" }))
        .collect()
}

/// The apps of the last request that the approval binds.
fn bound_apps(inner: &Inner) -> Vec<String> {
    let requested: Vec<String> = inner
        .starts
        .last()
        .and_then(|start| start["clients"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|client| client["clientId"].as_str().map(str::to_owned))
        .collect();
    match &inner.bound {
        Some(bound) => requested
            .into_iter()
            .filter(|id| bound.contains(id))
            .collect(),
        None => requested,
    }
}

async fn plan(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    let ticket = body["ticket"].as_str().unwrap_or_default();
    let Some(client_id) = bound_apps(&inner)
        .into_iter()
        .find(|id| approval::ticket(DEVICE_CODE, id) == ticket)
    else {
        return error(StatusCode::NOT_FOUND, "Unknown ticket");
    };
    if inner.expired_tickets.contains(&client_id) {
        return error(StatusCode::GONE, "This setup link has expired.");
    }
    if !inner.used_tickets.insert(client_id.clone()) {
        return error(StatusCode::GONE, "This setup link was used already.");
    }
    let Some(plan) = inner.plans.get(&client_id).cloned() else {
        return error(StatusCode::CONFLICT, "No plan for this app");
    };
    // The deployment keeps the setup of the plan, by its token.
    if let (Some(token), Some(setup)) = (plan["revokeToken"].as_str(), plan["setupId"].as_str()) {
        inner
            .kept
            .insert(token.to_owned(), (client_id.clone(), setup.to_owned()));
    }
    inner.redeemed.push(client_id);
    Json(json!({ "plan": plan })).into_response()
}

/// `POST /api/client-connections/refresh`, as the server answers it: the
/// fresh plan of the setup of a token, with a new token. A deployment of
/// before has no such route for the program (401).
async fn refresh(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    inner.refreshes.push(body.clone());
    if !keeps_setups(&inner) {
        return error(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    if let Some(run) = body.get("run") {
        let given = run.as_str().is_some_and(|run| inner.given.contains(run));
        if inner.no_runs || !given {
            return error(StatusCode::BAD_REQUEST, "Unknown field in the body: run");
        }
    }
    if let Some((status, message)) = inner.refresh_answers.pop_front() {
        return error(status, &message);
    }
    // A setup of the sign-in is named by its id, and keeps it.
    let of_grant = body["setupId"].as_str().map(kept_for_the_grant);
    let token = of_grant
        .clone()
        .unwrap_or_else(|| body["token"].as_str().unwrap_or_default().to_owned());
    let Some((client_id, setup)) = inner.kept.remove(&token) else {
        return error(StatusCode::NOT_FOUND, "Unknown setup token");
    };
    let Some(mut plan) = inner.plans.get(&client_id).cloned() else {
        inner.kept.insert(token, (client_id, setup));
        return error(StatusCode::CONFLICT, "No plan for this app");
    };
    inner.fresh_plans += 1;
    let fresh = of_grant
        .unwrap_or_else(|| format!("archestra_cst_fresh_{}_{}", client_id, inner.fresh_plans));
    plan["setupId"] = json!(setup);
    plan["revokeToken"] = json!(fresh);
    // The skills in the plugin of ChatGPT's tools: the plan of a setup
    // without them does not say that they come.
    if inner.without_skills.contains(&setup)
        && let Some(steps) = plan["steps"].as_array_mut()
    {
        steps.retain(|step| step["id"] != json!("chatgpt.skills"));
    }
    inner.kept.insert(fresh, (client_id, setup));
    // A run that the deployment gives is the page's, which chose the parts:
    // the plan gives what it asked for.
    let from_page = body.get("run").is_some();
    Json(json!({ "plan": plan, "fromPage": from_page })).into_response()
}

async fn reissue(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    let client_id = body["clientId"].as_str().unwrap_or_default().to_owned();
    inner.expired_tickets.remove(&client_id);
    inner.reissues.push(client_id);
    Json(json!({ "expiresAt": "2099-01-01T00:00:00.000Z" })).into_response()
}

async fn result(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let text = |name: &str| body[name].as_str().unwrap_or_default().to_owned();
    let mut inner = inner.lock().expect("the mock state");
    let more = body.as_object().is_some_and(|fields| {
        fields
            .keys()
            .any(|name| name != "token" && name != "outcome")
    });
    if inner.refuses_result_details && more {
        return error(StatusCode::BAD_REQUEST, "Unknown fields in the body");
    }
    // A deployment of before knows no such outcome.
    if body["outcome"] == json!("disconnected") && !keeps_setups(&inner) {
        return error(StatusCode::BAD_REQUEST, "Invalid request body");
    }
    inner.results.push((text("token"), text("outcome")));
    inner.result_bodies.push(body);
    StatusCode::NO_CONTENT.into_response()
}

/// `POST /api/client-connections/grant`: a new CLI grant for the approval.
async fn grant(State(inner): State<Shared>) -> Response {
    inner.lock().expect("the mock state").grant_redeems += 1;
    Json(json!({
        "access_token": "cli_at_mock",
        "token_type": "Bearer",
        "expires_in": 900,
        "expires_at": 4_102_444_800_u64,
        "refresh_token": "cli_rt_mock",
        "scope": "connect mcp llm:proxy offline_access",
        "account": { "email": "ada@example.com", "name": "Ada" },
    }))
    .into_response()
}

/// `POST /api/auth/oauth2/token`: a `connect` token of the CLI grant.
async fn connect_token() -> Response {
    Json(json!({
        "access_token": "cli_at_connect",
        "token_type": "Bearer",
        "expires_in": 900,
        "expires_at": 4_102_444_800_u64,
        "refresh_token": "cli_rt_mock",
        "scope": "connect",
    }))
    .into_response()
}

/// What the mock keeps a setup of the CLI grant under.
fn kept_for_the_grant(setup_id: &str) -> String {
    format!("setup of the grant: {setup_id}")
}

/// `POST /api/client-connections/setups/check`, as the server answers it: a
/// setup that it does not know is left out.
async fn check_setups(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    if body["token"] != json!("cli_at_connect") {
        return error(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    inner.checked_setups.push(body["setups"].clone());
    if let Some(status) = inner.setup_check_status {
        return error(status, "Try again later");
    }
    let setups: Vec<Value> = body["setups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|setup| {
            let id = &setup["setupId"];
            let ended = inner.setup_checks.get(id.as_str()?)?;
            Some(json!({ "setupId": id, "ended": ended }))
        })
        .collect();
    Json(json!({ "setups": setups })).into_response()
}

/// `POST /api/client-connections/setups`: the setups of a signed-in
/// computer, with no approval. Each has the id that its plan names, and its
/// plan comes from the refresh of its marker.
async fn prepare(State(inner): State<Shared>, Json(mut body): Json<Value>) -> Response {
    let mut inner = inner.lock().expect("the mock state");
    let token = body.as_object_mut().and_then(|body| body.remove("token"));
    if token != Some(json!("cli_at_connect")) {
        return error(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    inner.prepares.push(body.clone());
    let (mut setups, mut refused) = (Vec::new(), Vec::new());
    for client in body["clients"].as_array().into_iter().flatten() {
        let id = client["clientId"].as_str().unwrap_or_default().to_owned();
        if inner.leaves_out_ended && client["mode"] == json!("current") {
            continue;
        }
        if let Some(reason) = &inner.prepare_refusal {
            refused.push(json!({ "clientId": id, "reason": reason }));
            continue;
        }
        let left_out = |part: &str| {
            client["exclude"]
                .as_array()
                .is_some_and(|parts| parts.contains(&json!(part)))
        };
        let setup = format!("{:08}-0000-4000-8000-000000000000", inner.prepares.len());
        if left_out("skills") {
            inner.without_skills.insert(setup.clone());
        }
        inner
            .kept
            .insert(kept_for_the_grant(&setup), (id.clone(), setup.clone()));
        setups.push(json!({ "clientId": id, "setupId": setup }));
    }
    Json(json!({ "setups": setups, "refused": refused })).into_response()
}

/// `POST /api/desktop-devices/grant`: the device of the grant, with no key.
async fn device_link(State(inner): State<Shared>, Json(body): Json<Value>) -> Response {
    inner
        .lock()
        .expect("the mock state")
        .device_links
        .push(body);
    Json(json!({ "tunnelId": "tunnel_mock" })).into_response()
}
