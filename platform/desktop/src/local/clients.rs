//! The agents the local app's Connect page lists: each app this computer
//! connected, from its receipt, as the platform's `GET
//! /api/connected-clients` lists them. It writes nothing and asks no app:
//! the sign-in is the one the receipt recorded, as the tray icon shows it
//! before it has asked.

use std::path::{Path, PathBuf};

use local_server::{ClientPart, ClientSignIn, Clients, ConnectedClient, ConnectedClients};

use crate::connect::receipt::Receipt;

/// The agents connected from the home folder `home`.
pub struct HomeClients {
    pub home: PathBuf,
}

impl Clients for HomeClients {
    fn connected(&self) -> Result<ConnectedClients, String> {
        Ok(listed(&self.home))
    }
}

fn listed(home: &Path) -> ConnectedClients {
    let mut clients: Vec<ConnectedClient> = crate::contexts::connected_apps(home)
        .into_iter()
        .map(|(app, receipt)| client(app.label, &receipt))
        .collect();
    // Newest connect first, as the platform lists them.
    clients.sort_by(|a, b| b.last_connected_at.cmp(&a.last_connected_at));
    ConnectedClients {
        app_signed_in: crate::contexts::list(home)
            .is_ok_and(|contexts| contexts.iter().any(|context| context.connected)),
        clients,
    }
}

fn client(label: &str, receipt: &Receipt) -> ConnectedClient {
    ConnectedClient {
        client_id: receipt.client_id.clone(),
        name: label.to_owned(),
        last_connected_at: receipt.connected_at.clone(),
        device_names: Vec::new(),
        last_seen_at: None,
        parts: receipt
            .parts
            .iter()
            .map(|part| ClientPart {
                part: part.part.clone(),
                label: part.label.clone(),
                state: part.state.clone(),
                detail: part.detail.clone(),
            })
            .collect(),
        sign_in: receipt.sign_in.as_ref().map(|sign_in| ClientSignIn {
            state: sign_in.state.clone(),
            at: sign_in.at.clone(),
            how_to: Some(sign_in.how_to.clone()).filter(|how_to| !how_to.is_empty()),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_receipt_is_an_agent_and_a_home_with_none_has_none() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(listed(home.path()), ConnectedClients::default());

        let path = crate::connect::receipt::receipt_path(home.path(), "claude-code");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/receipts/claude-code-with-status.json"),
            &path,
        )
        .unwrap();
        let listed = listed(home.path());
        // No context: the program is not signed in anywhere.
        assert!(!listed.app_signed_in);
        let [agent] = listed.clients.as_slice() else {
            panic!("one agent: {listed:?}");
        };
        assert_eq!(agent.client_id, "claude-code");
        assert_eq!(agent.name, "Claude Code");
        assert_eq!(agent.last_seen_at, None);
        let parts: Vec<(&str, &str)> = agent
            .parts
            .iter()
            .map(|part| (part.part.as_str(), part.state.as_str()))
            .collect();
        assert_eq!(
            parts,
            [
                ("tools", "done"),
                ("proxy", "done"),
                ("skills", "done"),
                ("plugins", "needs_step"),
                ("launch", "done"),
            ]
        );
    }
}
