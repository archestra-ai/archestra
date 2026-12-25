//! The `claudeDesktopLocalGateway` step: the MCP gateway in a Claude
//! Desktop that is signed in to Claude.ai, with the LLM proxy off.
//!
//! In that mode Claude Desktop reads no connector from the setup's profile
//! (it takes only its own ones there, and says so in its log). What it does
//! take is a local MCP server: a program that it starts, named under
//! `mcpServers` of its own `claude_desktop_config.json`. So the program
//! names itself: Claude Desktop runs `archestra mcp-gateway --url
//! <deployment> --resource <gateway>` ([`super::relay`]), which passes each
//! message to the gateway with a token of the program's sign-in. The file
//! holds the program's path and those arguments, never a token.
//!
//! The `localGateway` step ([`write`]) is the same entry in the file of
//! another app that starts local MCP servers (Antigravity).

use serde_json::{Value, json};

use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::{Document, value_hash};
use crate::connect::plan::{DesktopLocalGateway, Step};
use crate::connect::steps::{Record, StepCx, set_key};

/// The first argument of the server: the command of this program.
pub(crate) const COMMAND: &str = "mcp-gateway";

/// The entry of the gateway among the local MCP servers.
fn entry(gateway: &DesktopLocalGateway, cx: &StepCx<'_>) -> Value {
    let program = crate::layout::program_path(cx.env.home());
    json!({
        "command": program.to_string_lossy(),
        "args": [
            COMMAND,
            "--url",
            crate::connect::remote::origin_of(&gateway.deployment),
            "--resource",
            gateway.url,
        ],
    })
}

/// What the part needs where Claude Desktop does not read the local
/// server: in a third-party mode with a profile that is not of the setup,
/// which a connect leaves as it is. `going`: the entries of the setup of
/// before, which the run takes out. `None`: Desktop reads its own file.
pub(crate) fn not_read(
    env: &crate::connect::paths::Environment,
    going: &[crate::connect::undo::UndoEntry],
) -> Option<String> {
    super::profile::third_party_with_another_profile(env, going).then(|| {
        "Claude Desktop is in third-party mode with another profile, where it does not read these tools. They are there once Claude Desktop is signed in to Claude.ai again: choose the Anthropic sign-in on its sign-in screen.".to_owned()
    })
}

pub(crate) fn apply(
    step: &Step,
    gateway: &DesktopLocalGateway,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    // The server is written all the same: it is there when Desktop leaves
    // that mode.
    if let Some(needed) = not_read(cx.env, cx.old) {
        cx.progress
            .line(crate::connect::progress::Line::Warn(needed));
    }
    write(step, gateway, cx, record)
}

/// Names this program as the gateway's server in the app's file.
pub(crate) fn write(
    step: &Step,
    gateway: &DesktopLocalGateway,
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
        &|current| cx.earlier.owns(step.part, current, current == &value),
        record,
    )
    .map(|outcome| outcome.entries)
}

/// The app's file names this program as the gateway's server.
pub(crate) fn holds(gateway: &DesktopLocalGateway, cx: &StepCx<'_>) -> bool {
    let wrote = value_hash(&entry(gateway, cx));
    cx.path(&gateway.file)
        .ok()
        .and_then(|file| std::fs::read(file).ok())
        .and_then(|bytes| Document::parse(&bytes).ok())
        .is_some_and(|document| document.get(&gateway.at).map(value_hash) == Some(wrote))
}
