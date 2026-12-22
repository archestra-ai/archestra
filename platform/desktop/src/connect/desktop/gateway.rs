//! The `claudeDesktopGateway` step: the MCP gateway as a connector of
//! Claude Desktop that needs no sign-in of its own.
//!
//! The program names itself as the connector's headers helper: Claude
//! Desktop runs `archestra token --url <deployment> --for mcp --resource
//! <gateway>` and sends what it prints, the `Authorization` header with a
//! token of the program's sign-in for that gateway. So the tools are there
//! once the app is connected, as for the apps that run in a terminal, with
//! no Connect button and no second sign-in in the browser. The profile
//! holds the program's path and those arguments, never a token.
//!
//! Claude Desktop keeps the header for [`HELPER_TTL_SECONDS`] and runs the
//! helper again a minute before. A token lasts 15 minutes, so the helper
//! prints one that lasts longer than it is kept ([`HELPER_TOKEN_LASTS`]).

use serde_json::{Value, json};

use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::{Document, value_hash};
use crate::connect::plan::{DesktopGateway, Step};
use crate::connect::steps::{Record, StepCx, set_key};

/// How long Claude Desktop keeps the header that the helper printed, in
/// seconds (`headersHelperTtlSec`).
const HELPER_TTL_SECONDS: u64 = 300;

/// How long the token that the helper prints must still last: as long as
/// Claude Desktop keeps it, and two minutes more for a request that is on
/// its way and for clocks that differ.
const HELPER_TOKEN_LASTS: u64 = HELPER_TTL_SECONDS + 120;

/// The entry of the gateway in `managedMcpServers`.
fn entry(gateway: &DesktopGateway, cx: &StepCx<'_>) -> Value {
    let program = crate::layout::program_path(cx.env.home());
    json!([{
        "name": gateway.name,
        "transport": "http",
        "url": gateway.url,
        "headersHelper": program.to_string_lossy(),
        "headersHelperArgs": [
            "token",
            "--url",
            crate::connect::remote::origin_of(&gateway.deployment),
            "--for",
            "mcp",
            "--resource",
            gateway.url,
            "--lasting",
            HELPER_TOKEN_LASTS.to_string(),
        ],
        "headersHelperTtlSec": HELPER_TTL_SECONDS,
    }])
}

pub(crate) fn apply(
    step: &Step,
    gateway: &DesktopGateway,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&gateway.file)?;
    let value = entry(gateway, cx);
    set_key(
        step,
        cx,
        &file,
        &gateway.at,
        &value,
        false,
        false,
        &|current| super::profile::of_an_earlier_setup(cx, step, &file, current, current == &value),
        record,
    )
    .map(|outcome| outcome.entries)
}

/// The profile has the gateway with this program as its helper.
pub(crate) fn holds(gateway: &DesktopGateway, cx: &StepCx<'_>) -> bool {
    let wrote = value_hash(&entry(gateway, cx));
    cx.path(&gateway.file)
        .ok()
        .and_then(|file| std::fs::read(file).ok())
        .and_then(|bytes| Document::parse(&bytes).ok())
        .is_some_and(|document| document.get(&gateway.at).map(value_hash) == Some(wrote))
}
