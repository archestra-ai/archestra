//! Connect on the person's own computer: `GET /api/connected-clients`, the agents this
//! computer connected to an Archestra, in the shape of the platform's route of that name
//! (`platform/backend/src/routes/connected-client`), so the Connect page reads either.
//!
//! The embedding program knows the agents (their receipts are its own), so it supplies them
//! through [`Clients`]; this crate only serves them.

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::routing::get;
use serde::Serialize;

use axum::http::StatusCode;

use crate::error::{ApiError, ApiResult};

/// Lists the agents this computer connected. The embedding program implements it from its
/// receipts; it is called on a blocking thread, on each read of the page.
pub trait Clients: Send + Sync {
    fn connected(&self) -> Result<ConnectedClients, String>;
}

/// The platform's `GET /api/connected-clients` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedClients {
    /// The program is signed in to an Archestra on this computer.
    pub app_signed_in: bool,
    /// Newest connect first.
    pub clients: Vec<ConnectedClient>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedClient {
    /// The app's id (`claude-code`, `codex`, …), as the platform names it.
    pub client_id: String,
    pub name: String,
    /// ISO 8601.
    pub last_connected_at: String,
    pub device_names: Vec<String>,
    /// Not known on this computer: the platform has it from the gateway.
    pub last_seen_at: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<ClientPart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<ClientSignIn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientPart {
    /// `tools`, `proxy`, `skills`, `plugins` or `launch`.
    pub part: String,
    pub label: String,
    /// `done` or `needs_step`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSignIn {
    /// `done`, `needed` or `failed`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub how_to: Option<String>,
}

pub(crate) fn routes(clients: Arc<dyn Clients>) -> Router {
    Router::new()
        .route("/connected-clients", get(connected_clients))
        .with_state(clients)
}

async fn connected_clients(State(clients): State<Arc<dyn Clients>>) -> ApiResult<ConnectedClients> {
    let internal = |message: String| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, message);
    let listed = tokio::task::spawn_blocking(move || clients.connected())
        .await
        .map_err(|error| internal(error.to_string()))?
        .map_err(internal)?;
    Ok(Json(listed))
}
