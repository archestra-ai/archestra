//! The connection the startup check works on: the app's receipt on this
//! computer, and the engine's disconnects. `archestra connect` wrote the
//! receipt; a disconnect here does what `archestra disconnect <app>` does.

use std::collections::BTreeSet;
use std::path::Path;

use super::Connection;
use super::descriptor::Permissions;
use crate::connect::command::{CommandRunner, SystemRunner};
use crate::connect::removal::{self, RemovalError, Removed, RevokeWait};
use crate::connect::tool_prefix::{self, PrefixChange, Synced};
use crate::connect::{AppSpec, Engine, Environment, Options, Part, Quiet, apps, leftover, receipt};

/// The app's setup as its receipt holds it.
pub struct ReceiptConnection {
    env: Environment,
    app: AppSpec,
    runner: Box<dyn CommandRunner>,
    options: Options,
    wait: RevokeWait,
}

impl ReceiptConnection {
    pub fn new(env: Environment, app: AppSpec) -> Self {
        Self {
            env,
            app,
            runner: Box::new(SystemRunner),
            options: Options::default(),
            wait: RevokeWait::LAUNCH,
        }
    }

    /// The same connection with another way to start programs (a test's
    /// stand-in for the app).
    pub fn with_runner(mut self, runner: Box<dyn CommandRunner>) -> Self {
        self.runner = runner;
        self
    }

    /// The same connection with other waits.
    pub fn with_options(mut self, options: Options) -> Self {
        self.options = options;
        self
    }

    /// The engine for this app. It prints nothing: the screen shows one
    /// line for a whole disconnect.
    fn engine(&self) -> Engine<'_> {
        Engine {
            env: &self.env,
            runner: self.runner.as_ref(),
            progress: &Quiet,
            options: self.options.clone(),
        }
    }

    fn remove(
        &self,
        work: impl FnOnce(&Engine<'_>) -> Result<Removed, RemovalError>,
    ) -> Result<Vec<String>, String> {
        let removed = work(&self.engine()).map_err(|error| error.to_string())?;
        if removed.outcome.left_behind.is_empty() {
            let label = apps::find(&self.app.client_id)
                .map_or(self.app.client_id.as_str(), |app| app.label);
            Ok(removed.sign_out_note(label).into_iter().collect())
        } else {
            Err(format!(
                "A part of the setup is still there. Run `archestra disconnect {}` to remove it.",
                self.app.client_id
            ))
        }
    }
}

/// The connection of `client_id`, when it is an app this program knows.
pub fn open(home: &Path, client_id: &str) -> Option<Box<dyn Connection>> {
    let app = apps::find(client_id)?;
    Some(Box::new(ReceiptConnection::new(
        Environment::of_this_process(home),
        app.spec(),
    )))
}

impl Connection for ReceiptConnection {
    fn connected_parts(&self) -> Option<BTreeSet<String>> {
        let receipt = receipt::load(self.env.home(), &self.app.client_id)
            .ok()
            .flatten()?;
        Some(
            removal::connected_parts(&receipt)
                .map(|part| part.name().to_owned())
                .collect(),
        )
    }

    fn marketplace_addresses(&self) -> Vec<String> {
        receipt::load(self.env.home(), &self.app.client_id)
            .ok()
            .flatten()
            .map(|receipt| crate::connect::git_credentials::registered_addresses(&receipt.undo))
            .unwrap_or_default()
    }

    fn disconnect_app(&mut self) -> Result<Vec<String>, String> {
        self.remove(|engine| {
            removal::disconnect_app(engine, self.app.clone(), None, self.wait, &mut || {})
        })
    }

    fn disconnect_parts(&mut self, parts: &[&str]) -> Result<Vec<String>, String> {
        let parts: Vec<Part> = parts
            .iter()
            .map(|name| Part::from_name(name).ok_or_else(|| format!("\"{name}\" is not a part")))
            .collect::<Result<_, _>>()?;
        self.remove(|engine| removal::disconnect_parts(engine, self.app.clone(), &parts, self.wait))
    }

    /// The receipt says which rules the setup owns: `old` is what the
    /// descriptor recorded, and the rules may already be further along.
    fn sync_tool_prefix(&mut self, permissions: &Permissions, _old: &str, new: &str) -> bool {
        let change = PrefixChange {
            step_id: &permissions.step_id,
            server_name: &permissions.server_name,
            tool_names: &permissions.tool_names,
            prefix: new,
        };
        match tool_prefix::sync(&self.engine(), &self.app, &change) {
            Ok(synced) => synced == Synced::Changed,
            Err(error) => {
                tracing::debug!(%error, "the permission rules keep their tool prefix for now");
                false
            }
        }
    }

    fn proxy_is_bedrock(&self) -> bool {
        receipt::load(self.env.home(), &self.app.client_id)
            .ok()
            .flatten()
            .is_some_and(|receipt| removal::proxy_is_bedrock(&receipt.undo))
    }

    fn sweep_leftovers(&mut self) {
        leftover::sweep(&self.engine(), &self.app);
    }
}
