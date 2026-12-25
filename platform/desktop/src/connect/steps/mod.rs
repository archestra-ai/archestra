//! The executors of the step types. Each one journals its undo entries
//! before it changes anything, makes its change by the edit rules
//! ([`super::edit`]), and returns its entries.
//!
//! Every step is idempotent: on a file that already has its result it
//! changes nothing and still returns its entries. On an update an entry
//! takes over what the old receipt's entry for the same target recorded
//! (contract §5, "two before values").

mod command;
mod file_write;
mod json;
pub(crate) mod model_catalog;
mod profile_block;
pub(crate) mod toml;

use super::command::{CommandEnv, CommandRunner};
use super::earlier::{Earlier, Group};
use super::edit::{EditCx, StepError};
use super::journal::JournalEntry;
use super::paths::{Environment, PathError, Paths};
use super::plan::{Action, AppSpec, NoteLevel, Step};
use super::progress::{Line, Progress};
use super::undo::{Target, Undo, UndoEntry};

pub(crate) use json::{SetState, set_key};

/// Records the complete list of a step's journal entries so far.
pub(crate) type Record<'r> = dyn FnMut(&[JournalEntry]) -> Result<(), StepError> + 'r;

/// What a step needs.
pub(crate) struct StepCx<'a> {
    pub edit: EditCx<'a>,
    pub paths: &'a Paths,
    /// For what a plan does not name: `ZDOTDIR` and the Documents folder.
    pub env: &'a Environment,
    pub runner: &'a dyn CommandRunner,
    pub progress: &'a dyn Progress,
    pub command_env: &'a CommandEnv,
    pub app: &'a AppSpec,
    /// The old receipt's entries (or those of an adopted setup).
    pub old: &'a [UndoEntry],
    /// What the step journaled before in this run, when it runs again
    /// because its result was gone.
    pub again: &'a [JournalEntry],
    /// What names the setup, and where an earlier one is in place.
    pub earlier: &'a Earlier,
    /// What Claude Desktop's steps reach outside the files.
    pub desktop: &'a dyn super::desktop::Services,
    /// What the plugins of Antigravity share in this run.
    pub antigravity: &'a super::antigravity::Shared,
    /// The person's request to cancel: a sign-in in the browser hears it.
    pub cancel: &'a super::cancel::CancelRequest,
    /// No person asked for this run: a step opens no page in the browser.
    /// (The run closes no app that runs either.)
    pub unattended: bool,
}

impl StepCx<'_> {
    pub(crate) fn old_entry(&self, target: &Target) -> Option<&Undo> {
        self.old
            .iter()
            .find(|entry| &entry.target() == target)
            .map(|entry| &entry.undo)
    }

    /// What a rollback takes back for `target` by the entries that the
    /// step journaled before in this run.
    pub(crate) fn changed_before(&self, target: &Target) -> Option<&Undo> {
        self.again
            .iter()
            .filter_map(|entry| entry.before.as_ref())
            .find(|entry| &entry.target() == target)
            .map(|entry| &entry.undo)
    }

    pub(crate) fn path(
        &self,
        path: &super::plan::PathRef,
    ) -> Result<std::path::PathBuf, StepError> {
        self.paths
            .path(path)
            .map_err(|error: PathError| StepError::Failed(error.to_string()))
    }
}

/// An undo entry of `step`.
pub(crate) fn entry_of(step: &Step, undo: Undo) -> UndoEntry {
    UndoEntry {
        step_id: step.id.clone(),
        part: step.part,
        undo,
    }
}

/// A journal entry of `step` that goes into the receipt.
pub(crate) fn journal_entry(step: &Step, before: Option<Undo>, entry: Undo) -> JournalEntry {
    journal_change(step, before, Some(entry))
}

/// A journal entry of `step`: `before` for a rollback, `entry` for the
/// receipt. A change that a disconnect does not undo has no `entry`.
pub(crate) fn journal_change(
    step: &Step,
    before: Option<Undo>,
    entry: Option<Undo>,
) -> JournalEntry {
    JournalEntry {
        step_id: step.id.clone(),
        before: before.map(|undo| entry_of(step, undo)),
        entry: entry.map(|undo| entry_of(step, undo)),
        settled: None,
    }
}

/// Runs one step and returns its journal entries.
pub(crate) fn apply(
    step: &Step,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    match &step.action {
        Action::FileWrite(write) => file_write::apply(step, write, cx, record),
        Action::JsonSet(set) => {
            let file = cx.path(&set.file)?;
            set_key(
                step,
                cx,
                &file,
                &set.at,
                &set.value,
                set.if_absent,
                false,
                // Claude Desktop's profile of the setup holds nothing of
                // the person's: what is in the place is an earlier setup's.
                &|current| {
                    super::desktop::profile::of_an_earlier_setup(
                        cx,
                        step,
                        &file,
                        current,
                        current == &set.value,
                    )
                },
                record,
            )
            .map(|outcome| outcome.entries)
        }
        Action::JsonSetProgramCommand(set) => {
            let file = cx.path(&set.file)?;
            let value = set.value(program_command_line(cx, &set.args));
            set_key(
                step,
                cx,
                &file,
                &set.at,
                &value,
                false,
                false,
                &|current| {
                    set.is_earlier_setup(current)
                        || cx.earlier.owns(step.part, current, current == &value)
                },
                record,
            )
            .map(|outcome| outcome.entries)
        }
        Action::JsonRemove(remove) => json::remove(step, remove, cx, record),
        Action::JsonListAdd(list) => json::list_add(step, list, cx, record),
        Action::JsonStringLines(lines) => json::string_lines(step, lines, cx, record),
        Action::Command(command) => command::apply(step, command, cx, record),
        Action::ProfileBlock(profile) => profile_block::apply(step, profile, cx, record),
        Action::ClaudeCodeMarketplace(marketplace) => {
            super::marketplace::apply(step, marketplace, cx, record)
        }
        Action::TomlSet(set) => toml::set(step, set, cx, record),
        Action::TomlRemove(remove) => toml::remove(step, remove, cx, record),
        Action::CodexMarketplace(marketplace) => {
            super::codex_marketplace::apply(step, marketplace, cx, record)
        }
        Action::CodexModelCatalog(catalog) => model_catalog::apply(step, catalog, cx, record),
        Action::ClaudeDesktopProfile(profile) => {
            super::desktop::profile::apply(step, profile, cx, record)
        }
        Action::ClaudeDesktopCredential(credential) => {
            super::desktop::credential::apply(step, credential, cx, record)
        }
        Action::ClaudeDesktopGateway(gateway) => {
            super::desktop::gateway::apply(step, gateway, cx, record)
        }
        Action::ClaudeDesktopLocalGateway(gateway) => {
            super::desktop::local_gateway::apply(step, gateway, cx, record)
        }
        Action::ClaudeDesktopMarketplace(marketplace) => {
            super::desktop::marketplace::apply(step, marketplace, cx, record)
        }
        Action::LocalGateway(gateway) => {
            super::desktop::local_gateway::write(step, gateway, cx, record)
        }
        Action::AntigravityPlugin(plugin) => super::antigravity::apply(step, plugin, cx, record),
        Action::Note(note) => {
            let text = note.text.clone();
            cx.progress.line(match note.level {
                NoteLevel::Ok => Line::Ok(text),
                NoteLevel::Warn => Line::Warn(text),
                NoteLevel::Info => Line::Info(text),
            });
            Ok(Vec::new())
        }
    }
}

/// An earlier setup's value is in place where `step` writes, and no
/// receipt keeps it: a value that names the setup, the marketplace
/// registered from the setup, or a plugin installed from it.
pub(crate) fn earlier_setup_in_place(step: &Step, cx: &StepCx<'_>) -> bool {
    match &step.action {
        Action::JsonSet(set) => json::unkept_value(cx, &set.file, &set.at)
            .is_some_and(|current| cx.earlier.names_setup(&current)),
        Action::JsonSetProgramCommand(set) => json::unkept_value(cx, &set.file, &set.at)
            .is_some_and(|current| {
                set.is_earlier_setup(&current) || cx.earlier.names_setup(&current)
            }),
        Action::TomlSet(set) => toml::unkept_value(cx, &set.file, &set.at)
            .is_some_and(|current| cx.earlier.names_setup(&current)),
        Action::ClaudeCodeMarketplace(marketplace) => {
            super::marketplace::unkept_earlier(marketplace, cx)
        }
        Action::CodexMarketplace(marketplace) => {
            super::codex_marketplace::unkept_earlier(marketplace, cx)
        }
        // A plugin of the setup's marketplace (its reference names it).
        Action::Command(command) if Group::of(step.part) == Some(Group::Marketplace) => {
            command::unkept_present(step, command, cx)
        }
        // What Archestra's installer for Claude Desktop left in the
        // setup's profile: the gateway and the marketplace of this
        // deployment. With their part off, the run takes them out, or
        // Desktop would go on using them.
        Action::ClaudeDesktopGateway(gateway) => json::unkept_value(cx, &gateway.file, &gateway.at)
            .is_some_and(|current| cx.earlier.names_setup(&current)),
        Action::ClaudeDesktopMarketplace(marketplace) => {
            json::unkept_value(cx, &marketplace.file, &marketplace.at)
                .is_some_and(|current| cx.earlier.names_setup(&current))
        }
        _ => false,
    }
}

/// The command line that runs this program with `args`, for the shell that
/// an app runs a helper with: `/bin/sh`, or `cmd` on Windows.
pub(crate) fn program_command_line(cx: &StepCx<'_>, args: &[String]) -> String {
    let program = crate::layout::program_path(cx.env.home());
    command_line(&program.to_string_lossy(), args, cfg!(windows))
}

/// `program` and `args`, each quoted where it needs it. `cmd` takes double
/// quotes; a plan's arguments have none, and no `%` (checked with the plan).
fn command_line(program: &str, args: &[String], windows: bool) -> String {
    let quote = |word: &str| -> String {
        let plain = !word.is_empty()
            && word
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_./:=@+,".contains(c));
        if plain {
            return word.to_owned();
        }
        if windows {
            format!("\"{word}\"")
        } else {
            format!("'{}'", word.replace('\'', "'\\''"))
        }
    };
    std::iter::once(program)
        .chain(args.iter().map(String::as_str))
        .map(quote)
        .collect::<Vec<_>>()
        .join(" ")
}

/// `true` when the result of a step is still in place: the check of a
/// commit (contract §8, step 7).
pub(crate) fn holds(step: &Step, entries: &[JournalEntry], cx: &StepCx<'_>) -> bool {
    match &step.action {
        Action::FileWrite(write) => cx.path(&write.path).is_ok_and(|path| {
            std::fs::read(path).is_ok_and(|bytes| bytes == write.content.as_bytes())
        }),
        Action::JsonSet(_)
        | Action::JsonSetProgramCommand(_)
        | Action::JsonListAdd(_)
        | Action::JsonStringLines(_) => json::holds(step, entries, cx),
        Action::JsonRemove(remove) => json::removal_holds(remove, cx),
        // A command that failed with a warning made no change to check:
        // running it again would only fail and warn again.
        Action::Command(_) if entries.iter().all(|entry| entry.before.is_none()) => true,
        Action::Command(command) => command.present.as_ref().is_none_or(|present| {
            if cx
                .path(&present.file)
                .is_ok_and(|file| super::toml_text::is_toml(&file))
            {
                toml::key_exists(cx, &present.file, &present.at)
            } else {
                json::key_exists(cx, &present.file, &present.at)
            }
        }),
        Action::ProfileBlock(_) => profile_block::holds(entries),
        Action::ClaudeCodeMarketplace(marketplace) => super::marketplace::holds(marketplace, cx),
        Action::TomlSet(set) => toml::holds(set, cx),
        Action::TomlRemove(remove) => toml::removal_holds(remove, cx),
        Action::CodexMarketplace(marketplace) => super::codex_marketplace::holds(marketplace, cx),
        Action::CodexModelCatalog(catalog) => cx
            .path(&catalog.path)
            .is_ok_and(|path| model_catalog::is_direct_catalog_file(&path)),
        Action::ClaudeDesktopProfile(profile) => super::desktop::profile::holds(profile, cx),
        Action::ClaudeDesktopCredential(credential) => {
            super::desktop::credential::holds(credential, cx)
        }
        Action::ClaudeDesktopGateway(gateway) => super::desktop::gateway::holds(gateway, cx),
        Action::ClaudeDesktopLocalGateway(gateway) | Action::LocalGateway(gateway) => {
            super::desktop::local_gateway::holds(gateway, cx)
        }
        // As a command that failed with a warning.
        Action::AntigravityPlugin(plugin)
            if plugin.on_failure.is_some()
                && entries.iter().all(|entry| entry.before.is_none()) =>
        {
            true
        }
        Action::AntigravityPlugin(plugin) => super::antigravity::holds(plugin, cx),
        Action::ClaudeDesktopMarketplace(marketplace) => {
            super::desktop::marketplace::holds(marketplace, cx)
        }
        Action::Note(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::command_line;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|word| (*word).to_owned()).collect()
    }

    #[test]
    fn a_program_command_is_quoted_for_sh() {
        assert_eq!(
            command_line(
                "/Users/ada lovelace/.archestra/bin/archestra",
                &args(&["token", "--url", "https://a.example.com", "--for", "llm"]),
                false,
            ),
            "'/Users/ada lovelace/.archestra/bin/archestra' token --url https://a.example.com --for llm"
        );
        assert_eq!(
            command_line("/home/o'neil/archestra", &args(&["a b"]), false),
            "'/home/o'\\''neil/archestra' 'a b'"
        );
    }

    #[test]
    fn a_program_command_is_quoted_for_cmd() {
        assert_eq!(
            command_line(
                r"C:\Users\Ada\.archestra\bin\archestra.exe",
                &args(&[
                    "token",
                    "--resource",
                    "https://a.example.com/v1/mcp/x?y=1&z=2"
                ]),
                true,
            ),
            r#""C:\Users\Ada\.archestra\bin\archestra.exe" token --resource "https://a.example.com/v1/mcp/x?y=1&z=2""#
        );
    }
}
