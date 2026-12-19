//! How the device of this computer proves itself to Archestra: the MCP
//! bridge's tunnel and the uploads of the sessions. The only credential of
//! the computer is the sign-in of `archestra login` (the CLI grant, in
//! [`crate::grant`]). Each request carries a short-lived `device` token that
//! the grant gives, renewed before it ends and once more when Archestra
//! refuses it. No key of the device is kept anywhere.

use std::path::PathBuf;

use crate::bridge::control_plane::{self, ControlPlaneError};
use crate::grant::{self, GrantError, Purpose};

/// Where the `device` tokens come from.
#[derive(Clone)]
pub enum DeviceAuth {
    /// The grant of this computer for the deployment, in this home folder.
    Grant { home: PathBuf },
    /// A token the caller holds: the tests, against a mock Archestra.
    Fixed(String),
}

impl std::fmt::Debug for DeviceAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Grant { home } => f.debug_struct("Grant").field("home", home).finish(),
            Self::Fixed(_) => f.write_str("Fixed(..)"),
        }
    }
}

impl DeviceAuth {
    /// The grant of the user who runs this program. `None`: no home folder.
    pub fn of_this_user() -> Option<Self> {
        std::env::home_dir().map(|home| Self::Grant { home })
    }

    /// A `device` token for `base_url`.
    pub(crate) async fn token(&self, base_url: &str) -> Result<String, ControlPlaneError> {
        match self {
            Self::Fixed(token) => Ok(token.clone()),
            Self::Grant { home } => {
                let remote = remote(home, base_url)?;
                grant::token_for(home, &remote, &Purpose::Device)
                    .await
                    .map(|held| held.token)
                    .map_err(of_grant)
            }
        }
    }

    /// A token after Archestra refused `refused` (401). A fixed token has
    /// no other: the refusal stands.
    pub(crate) async fn after_refusal(
        &self,
        base_url: &str,
        refused: &str,
    ) -> Result<String, ControlPlaneError> {
        match self {
            Self::Fixed(_) => Err(ControlPlaneError::Status(401)),
            Self::Grant { home } => {
                let remote = remote(home, base_url)?;
                grant::token_after_refusal(home, &remote, &Purpose::Device, refused)
                    .await
                    .map(|held| held.token)
                    .map_err(of_grant)
            }
        }
    }

    /// Links the device of this computer to the grant, with no approval:
    /// the sign-in is the approval. Archestra keeps one device for each
    /// person, so this replaces the device of another computer of theirs.
    /// The id of the device's tunnel.
    pub(crate) async fn link(
        &self,
        http: &reqwest::Client,
        base_url: &str,
    ) -> Result<String, ControlPlaneError> {
        let Self::Grant { home } = self else {
            return Err(ControlPlaneError::SignedOut(base_url.to_owned()));
        };
        let remote = remote(home, base_url)?;
        let connect = grant::connect_token(home, &remote)
            .await
            .map_err(of_grant)?;
        let device = control_plane::register_with_grant(
            http,
            base_url,
            &connect,
            &crate::bridge::sign_in::device_name(),
            std::env::consts::OS,
        )
        .await?;
        Ok(device.tunnel_id)
    }

    /// This computer holds a sign-in for `base_url`. A fixed token is one.
    pub fn signed_in(&self, base_url: &str) -> bool {
        match self {
            Self::Fixed(_) => true,
            Self::Grant { home } => {
                grant::signed_in(home, &crate::connect::remote::origin_of(base_url)).is_some()
            }
        }
    }
}

fn remote(
    home: &std::path::Path,
    base_url: &str,
) -> Result<crate::connect::remote::Remote, ControlPlaneError> {
    crate::connect::remote::Remote::new(base_url)
        .map(|remote| remote.with_home(home))
        .map_err(|error| ControlPlaneError::Grant(error.to_string()))
}

fn of_grant(error: GrantError) -> ControlPlaneError {
    match error {
        GrantError::SignedOut(origin) => ControlPlaneError::SignedOut(origin),
        GrantError::NotLinked(origin) => ControlPlaneError::NotLinked(origin),
        other => ControlPlaneError::Grant(other.to_string()),
    }
}
