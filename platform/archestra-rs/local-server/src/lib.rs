//! The Archestra pages served from a person's own computer, to that person alone.
//!
//! One router, one auth layer, one static-file handler for the embedded pages, and an area
//! module per product area: `nocturne` and `connect`. The embedding program (the `archestra`
//! binary) binds a [`Server`], opens its launch link, and supplies what only it has through
//! [`Applier`].
//!
//! Unix only: on Windows the crate is empty.

#![cfg(unix)]

mod assets;
mod auth;
mod connect;
mod error;
mod nocturne;
mod server;

pub use auth::{LAUNCH_PATH, SESSION_PATH};
pub use connect::{ClientPart, ClientSignIn, Clients, ConnectedClient, ConnectedClients};
pub use nocturne::Applier;
pub use server::{App, Launcher, Options, Server, ServerInfo, StartError};

/// The model access and session filter of a run, as `Options` takes them.
pub use nocturne_local::llm::ModelAccess;
pub use nocturne_local::pipeline::SessionFilter;
/// What an [`Applier`] gets: a proposal with the insights it cites.
pub use nocturne_local::store::types::ProposalDetail;
