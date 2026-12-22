//! The `claudeDesktopMarketplace` step: the organization's marketplace in
//! the setup's profile (`allowedPluginMarketplaces`).
//!
//! Claude Desktop installs a marketplace by itself only when it names a
//! commit, so the program asks the marketplace for the commit of its `HEAD`
//! and pins it. A connect again pins the revision of that day. Over
//! `http://` (a deployment on this computer) Claude Desktop takes no
//! marketplace at all, and says so in its log: the step writes the entry as
//! it is, and the part says what it needs in place of "connected"
//! ([`needs_https`]).

use serde_json::json;

use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::plan::{DesktopMarketplace, Step};
use crate::connect::progress::Line;
use crate::connect::steps::{Record, StepCx, set_key};

pub(crate) fn apply(
    step: &Step,
    marketplace: &DesktopMarketplace,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&marketplace.file)?;
    let name = &marketplace.name;
    let mut entry = json!({
        "source": "git",
        "url": marketplace.clone_url,
        "expectedName": name,
    });
    if marketplace.clone_url.starts_with("https://") {
        let revision = cx
            .desktop
            .head_revision(&marketplace.clone_url)
            .map_err(|reason| {
                StepError::Failed(format!(
                    "Could not pin the \"{name}\" marketplace: {reason}. Shared skills were not set up"
                ))
            })?;
        entry["ref"] = json!(revision);
        entry["installationPreference"] = json!("auto_install");
    } else if let Some(needed) = needs_https(marketplace) {
        cx.progress.line(Line::Warn(needed));
    }
    let value = json!([entry]);
    set_key(
        step,
        cx,
        &file,
        &marketplace.at,
        &value,
        false,
        false,
        &|current| super::profile::of_an_earlier_setup(cx, step, &file, current, current == &value),
        record,
    )
    .map(|outcome| outcome.entries)
}

/// What the part needs where the marketplace is not served over HTTPS:
/// Claude Desktop takes none from such an address, so its skills and
/// plugins are not there. `None`: over HTTPS, where Claude Desktop installs
/// it by itself.
pub(crate) fn needs_https(marketplace: &DesktopMarketplace) -> Option<String> {
    (!marketplace.clone_url.starts_with("https://")).then(|| {
        format!(
            "Claude Desktop takes a marketplace only over HTTPS, so it does not install \"{}\" from this Archestra. Its skills and plugins come once Archestra is served over HTTPS.",
            marketplace.name
        )
    })
}

/// The profile allows the marketplace from this address.
pub(crate) fn holds(marketplace: &DesktopMarketplace, cx: &StepCx<'_>) -> bool {
    cx.path(&marketplace.file)
        .ok()
        .and_then(|file| std::fs::read(file).ok())
        .and_then(|bytes| crate::connect::json_text::Document::parse(&bytes).ok())
        .is_some_and(|document| {
            document
                .get(&marketplace.at)
                .and_then(serde_json::Value::as_array)
                .is_some_and(|items| {
                    items.iter().any(|item| {
                        item.get("url").and_then(serde_json::Value::as_str)
                            == Some(marketplace.clone_url.as_str())
                    })
                })
        })
}
