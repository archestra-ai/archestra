//! The receipt of an app's setup: `~/.archestra/connections/<clientId>.json`,
//! mode 0600, replaced in one rename. It is written as the last step of a
//! connect and holds everything a disconnect needs, also with no network:
//! the resolved paths and the undo entries, in the order the steps ran.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::paths::Paths;
use super::plan::{PROGRAM_VERSION, Part, SignInCheck};
use super::undo::UndoEntry;

/// The `format` of the receipts that this program writes and reads.
pub const RECEIPT_FORMAT: u64 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub format: u64,
    pub client_id: String,
    /// `None`: the server could not name its deployment.
    #[serde(default)]
    pub deployment_id: Option<String>,
    pub base_url: String,
    pub setup_id: String,
    pub revision: u64,
    pub connected_at: String,
    pub program_version: String,
    pub paths: Paths,
    pub undo: Vec<UndoEntry>,
    /// Revokes this setup, and nothing else (design §10.3).
    pub revoke_token: String,
    /// The parts of the setup, each with its state, in the order shown.
    /// Optional both ways: a receipt of an earlier program has none, and an
    /// earlier program ignores them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<PartStatus>,
    /// The sign-in of the app to the MCP gateway, when its setup has one.
    /// Optional both ways, as `parts`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SignInStatus>,
    /// The parts the person turned off on this computer
    /// (`archestra disconnect <app> --part`). The setup in Archestra still
    /// has them: each fresh plan of the setup is applied without them, until
    /// `archestra connect <app> --part` turns them on again. Optional both
    /// ways, as `parts`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub off: Vec<Part>,
    /// A dev build made the setup, under its own sign-in
    /// ([`crate::grant::secrets::dev_build`]): only a dev build gets its
    /// credentials, and the release gets those of a setup without it. The
    /// other kind of build takes the app for connected elsewhere
    /// ([`Receipt::of_this_build`]). Optional both ways, as `parts`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub dev_build: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// A part of a setup as it was left. The names and states are texts, so
/// that a receipt of a later program with a part or a state this one does
/// not know still loads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartStatus {
    /// `tools`, `proxy`, `skills`, `plugins` or `launch`.
    pub part: String,
    /// The name a person reads.
    pub label: String,
    /// `done`, or `needs_step` (a step the person does by hand).
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// The states of a part in a receipt.
pub const PART_DONE: &str = "done";
pub const PART_NEEDS_STEP: &str = "needs_step";
/// A part that the person turned off on this computer: the setup has it,
/// and it is not in place here. Only a status says it; a receipt keeps it
/// in `off`.
pub const PART_OFF: &str = "off";

/// The sign-in of an app to the MCP gateway, as it was left, and how to do
/// it again (`archestra connect <app> --sign-in`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInStatus {
    /// `done`, `needed` or `failed`.
    pub state: String,
    /// When the state was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// The command of the sign-in. `None`: the person does it by hand.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub how_to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<SignInCheck>,
    /// The command runs only in a terminal (the plan's `terminal`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub terminal: bool,
    /// The app's command that clears its sign-in (the plan's `signOut`),
    /// kept so that a disconnect with no network can run it. Optional both
    /// ways: a receipt of an earlier program has none, and an earlier
    /// program ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_out: Option<Vec<String>>,
}

/// The states of a sign-in in a receipt.
pub const SIGNED_IN: &str = "done";
pub const SIGN_IN_NEEDED: &str = "needed";
pub const SIGN_IN_FAILED: &str = "failed";

impl SignInStatus {
    pub fn is_done(&self) -> bool {
        self.state == SIGNED_IN
    }

    /// The sign-out command, when the setup has one.
    pub fn sign_out_argv(&self) -> Option<&[String]> {
        self.sign_out.as_deref().filter(|argv| !argv.is_empty())
    }
}

impl Receipt {
    /// Each part this setup gives on this computer, or kept off here, with
    /// whether it is on: the parts of the setup in the order shown.
    pub fn part_switches(&self) -> Vec<(Part, bool)> {
        Part::ALL
            .into_iter()
            .filter_map(|part| {
                if self.off.contains(&part) {
                    Some((part, false))
                } else {
                    self.parts
                        .iter()
                        .any(|status| status.part == part.name())
                        .then_some((part, true))
                }
            })
            .collect()
    }

    /// The parts of the setup with the ones turned off, in the order shown:
    /// a turned-off part says [`PART_OFF`].
    pub fn parts_with_off(&self) -> Vec<PartStatus> {
        let mut parts = self.parts.clone();
        parts.extend(self.off.iter().map(|part| PartStatus {
            part: part.name().to_owned(),
            label: part.label().to_owned(),
            state: PART_OFF.to_owned(),
            detail: None,
        }));
        parts.sort_by_key(|status| {
            Part::from_name(&status.part)
                .and_then(|part| Part::ALL.iter().position(|all| *all == part))
                .unwrap_or(Part::ALL.len())
        });
        parts
    }

    /// Records parts as turned off on this computer: they leave the parts
    /// of the setup and join `off`.
    pub fn turn_off(&mut self, parts: &[Part]) {
        self.parts.retain(|status| {
            Part::from_name(&status.part).is_none_or(|part| !parts.contains(&part))
        });
        for part in parts {
            if !self.off.contains(part) {
                self.off.push(*part);
            }
        }
        self.off.sort();
        // The sign-in is the MCP gateway's: it goes with the Tools part.
        if parts.contains(&Part::Tools) {
            self.sign_in = None;
        }
    }

    /// The parts and the sign-in as the result route takes them.
    pub fn result_details(&self) -> Value {
        let parts: Vec<Value> = self
            .parts
            .iter()
            .map(|part| {
                let mut value = serde_json::json!({
                    "part": part.part, "label": part.label, "state": part.state,
                });
                if let Some(detail) = &part.detail {
                    value["detail"] = Value::from(detail.as_str());
                }
                value
            })
            .collect();
        let mut details = serde_json::json!({ "parts": parts });
        if let Some(sign_in) = &self.sign_in {
            let mut value = serde_json::json!({ "state": sign_in.state });
            if let Some(at) = &sign_in.at {
                value["at"] = Value::from(at.as_str());
            }
            details["signIn"] = value;
        }
        details
    }
}

#[derive(Debug, Error)]
pub enum ReceiptError {
    #[error(
        "The connection of {client_id} was saved by a newer archestra (receipt format {found}; this archestra {PROGRAM_VERSION} reads format {RECEIPT_FORMAT}). Run `archestra update`, then try again. Nothing was changed."
    )]
    Newer { client_id: String, found: u64 },
    #[error("The connection file {} could not be read: {reason}. Nothing was changed.", path.display())]
    Invalid { path: PathBuf, reason: String },
    #[error("The connection file {} could not be read or written: {source}", path.display())]
    Io { path: PathBuf, source: io::Error },
}

/// The receipt file of an app.
pub fn receipt_path(home: &Path, client_id: &str) -> PathBuf {
    crate::layout::connections_dir(home).join(format!("{client_id}.json"))
}

/// The receipt of an app, if it has one. A receipt of a newer format is
/// refused, so that nothing is changed with it.
pub fn load(home: &Path, client_id: &str) -> Result<Option<Receipt>, ReceiptError> {
    let path = receipt_path(home, client_id);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => return Err(ReceiptError::Io { path, source }),
    };
    let invalid = |reason: String| ReceiptError::Invalid {
        path: path.clone(),
        reason,
    };
    let value: Value = serde_json::from_str(&text).map_err(|error| invalid(error.to_string()))?;
    let found = value.get("format").and_then(Value::as_u64).unwrap_or(0);
    if found > RECEIPT_FORMAT {
        return Err(ReceiptError::Newer {
            client_id: client_id.to_owned(),
            found,
        });
    }
    if found != RECEIPT_FORMAT {
        return Err(invalid(format!("its format is {found}")));
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(|error| invalid(error.to_string()))
}

impl Receipt {
    /// Made by this kind of build: a dev build, or not
    /// ([`Receipt::dev_build`]). Its setup is of this build's sign-in.
    pub fn of_this_build(&self) -> bool {
        self.dev_build == crate::grant::secrets::dev_build()
    }

    /// The build that made the setup, as a person reads it, for one of the
    /// other kind ([`Receipt::of_this_build`]).
    pub fn made_by(&self) -> &'static str {
        if self.dev_build {
            "a dev build"
        } else {
            "the release"
        }
    }

    /// Writes the receipt in one rename, with mode 0600.
    pub(crate) fn save(&self, home: &Path) -> Result<(), ReceiptError> {
        let path = receipt_path(home, &self.client_id);
        let text = self.to_text();
        super::files::write_private(&path, text.as_bytes())
            .map_err(|source| ReceiptError::Io { path, source })
    }

    /// The text the receipt file holds.
    pub(crate) fn to_text(&self) -> String {
        let mut text = serde_json::to_string_pretty(self).unwrap_or_default();
        text.push('\n');
        text
    }
}

/// Deletes an app's receipt. No receipt is not an error.
pub(crate) fn remove(home: &Path, client_id: &str) -> Result<(), ReceiptError> {
    let path = receipt_path(home, client_id);
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(ReceiptError::Io { path, source }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn receipt() -> Receipt {
        Receipt {
            format: RECEIPT_FORMAT,
            client_id: "claude-code".to_owned(),
            deployment_id: Some("d".to_owned()),
            base_url: "https://a.example".to_owned(),
            setup_id: "s".to_owned(),
            revision: 1,
            connected_at: "2026-12-09T12:00:00Z".to_owned(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths: Paths::default(),
            undo: Vec::new(),
            revoke_token: "t".to_owned(),
            dev_build: false,
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
        }
    }

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/receipts")
            .join(name);
        fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
    }

    fn load_text(text: &str) -> Result<Option<Receipt>, ReceiptError> {
        let home = tempfile::tempdir().expect("home");
        let path = receipt_path(home.path(), "claude-code");
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, text).expect("write");
        load(home.path(), "claude-code")
    }

    /// A part turned off leaves the parts and joins `off`; the status shows
    /// it as off, in its place. With the tools goes the sign-in. `off` is
    /// kept through a save and a load, and a receipt with none writes none.
    #[test]
    fn a_part_turned_off_is_kept_as_off() {
        let mut receipt = load_text(&fixture("claude-code-with-status.json"))
            .expect("load")
            .expect("a receipt");
        assert!(!receipt.to_text().contains("\"off\""));
        assert!(receipt.part_switches().iter().all(|(_, on)| *on));

        receipt.turn_off(&[Part::Proxy]);
        assert!(receipt.parts.iter().all(|part| part.part != "proxy"));
        assert_eq!(receipt.off, [Part::Proxy]);
        assert!(receipt.sign_in.is_some());
        assert_eq!(
            receipt.part_switches(),
            [
                (Part::Tools, true),
                (Part::Proxy, false),
                (Part::Skills, true),
                (Part::Plugins, true),
                (Part::Launch, true),
            ]
        );
        let shown: Vec<(String, String)> = receipt
            .parts_with_off()
            .into_iter()
            .map(|part| (part.part, part.state))
            .collect();
        assert_eq!(shown[1], ("proxy".to_owned(), PART_OFF.to_owned()));
        assert_eq!(shown.len(), 5);

        receipt.turn_off(&[Part::Tools, Part::Proxy]);
        assert_eq!(receipt.off, [Part::Tools, Part::Proxy]);
        assert_eq!(receipt.sign_in, None);

        let again = load_text(&receipt.to_text())
            .expect("load")
            .expect("a receipt");
        assert_eq!(again.off, [Part::Tools, Part::Proxy]);
    }

    /// A receipt as the program wrote it before parts and sign-in were
    /// kept: it loads, with neither.
    #[test]
    fn a_receipt_of_before_the_status_loads() {
        let receipt = load_text(&fixture("claude-code-before-status.json"))
            .expect("load")
            .expect("a receipt");
        assert_eq!(receipt.client_id, "claude-code");
        assert!(!receipt.undo.is_empty());
        assert!(receipt.parts.is_empty());
        assert_eq!(receipt.sign_in, None);
    }

    /// A receipt of now keeps its parts and sign-in through a load and a
    /// save, and a field this program does not know is ignored, as the
    /// program before ignores `parts` and `signIn` (its receipt has the same
    /// serde attributes: no `deny_unknown_fields`).
    #[test]
    fn a_receipt_with_the_status_round_trips_and_unknown_fields_are_ignored() {
        let text = fixture("claude-code-with-status.json");
        let receipt = load_text(&text).expect("load").expect("a receipt");
        let parts: Vec<(&str, &str)> = receipt
            .parts
            .iter()
            .map(|part| (part.part.as_str(), part.state.as_str()))
            .collect();
        assert_eq!(
            parts,
            [
                ("tools", PART_DONE),
                ("proxy", PART_DONE),
                ("skills", PART_DONE),
                ("plugins", PART_NEEDS_STEP),
                ("launch", PART_DONE),
            ]
        );
        let sign_in = receipt.sign_in.clone().expect("the sign-in");
        assert_eq!(sign_in.state, SIGN_IN_NEEDED);
        assert!(sign_in.check.is_some());
        assert!(sign_in.terminal);
        assert_eq!(
            sign_in.sign_out_argv(),
            Some(
                ["claude", "mcp", "logout", "prod_gateway"]
                    .map(str::to_owned)
                    .as_slice()
            )
        );
        assert_eq!(receipt.to_text(), text);

        // A receipt of the program before the sign-out loads with none.
        let mut earlier: Value = serde_json::from_str(&text).expect("JSON");
        earlier["signIn"]
            .as_object_mut()
            .expect("the sign-in")
            .remove("signOut");
        let earlier = load_text(&earlier.to_string())
            .expect("load")
            .expect("a receipt");
        let sign_in = earlier.sign_in.expect("the sign-in");
        assert_eq!(sign_in.sign_out_argv(), None);
        assert!(sign_in.check.is_some());

        let mut value: Value = serde_json::from_str(&text).expect("JSON");
        value["later"] = serde_json::json!({ "anything": [1, 2] });
        value["parts"][0]["later"] = serde_json::json!(true);
        value["parts"][1]["state"] = serde_json::json!("a state of later");
        value["signIn"]["later"] = serde_json::json!("x");
        let later = load_text(&value.to_string())
            .expect("load")
            .expect("a receipt");
        assert_eq!(later.parts[1].state, "a state of later");
        assert_eq!(
            later.sign_in.map(|sign_in| sign_in.state),
            Some(SIGN_IN_NEEDED.to_owned())
        );
    }

    #[test]
    fn a_receipt_round_trips_with_mode_0600() {
        let home = tempfile::tempdir().expect("home");
        assert!(load(home.path(), "claude-code").expect("none").is_none());
        receipt().save(home.path()).expect("save");
        assert_eq!(
            load(home.path(), "claude-code").expect("load"),
            Some(receipt())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(receipt_path(home.path(), "claude-code"))
                .expect("meta")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        remove(home.path(), "claude-code").expect("remove");
        remove(home.path(), "claude-code").expect("again");

        // A deployment the server could not name is kept as null.
        let unnamed = Receipt {
            deployment_id: None,
            ..receipt()
        };
        assert!(unnamed.to_text().contains("\"deploymentId\": null"));
        unnamed.save(home.path()).expect("save");
        assert_eq!(
            load(home.path(), "claude-code").expect("load"),
            Some(unnamed)
        );
    }

    #[test]
    fn a_newer_receipt_is_refused_and_kept() {
        let home = tempfile::tempdir().expect("home");
        let path = receipt_path(home.path(), "claude-code");
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, r#"{"format": 2, "anything": "new"}"#).expect("write");
        let error = load(home.path(), "claude-code").expect_err("newer");
        assert!(matches!(error, ReceiptError::Newer { found: 2, .. }));
        assert!(error.to_string().contains("archestra update"), "{error}");
        assert!(path.exists());
    }

    /// A receipt says which kind of build made its setup; one of before is
    /// the release's, and the file of a release receipt has no such field.
    #[test]
    fn a_receipt_names_the_kind_of_build_that_made_it() {
        let release = receipt();
        assert!(!release.to_text().contains("devBuild"));
        assert!(release.of_this_build());
        let dev = Receipt {
            dev_build: true,
            ..receipt()
        };
        assert!(dev.to_text().contains("\"devBuild\": true"));
        let home = tempfile::tempdir().expect("home");
        dev.save(home.path()).expect("save");
        let loaded = load(home.path(), "claude-code")
            .expect("load")
            .expect("receipt");
        assert!(loaded.dev_build);
        assert!(!loaded.of_this_build());
        assert_eq!(loaded.made_by(), "a dev build");
        crate::grant::secrets::memory::be_a_dev_build_in_this_thread();
        assert!(loaded.of_this_build());
        assert!(!release.of_this_build());
        assert_eq!(release.made_by(), "the release");
    }
}
