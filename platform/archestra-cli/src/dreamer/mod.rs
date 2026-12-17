//! `archestra dreamer`: the person's personal Dreamer proposals, which
//! change their own files in the home folder (`~/.claude/CLAUDE.md`, a skill
//! in `~/.claude/skills`). `list` shows those not applied yet, `show` one
//! change in full, and `apply` writes it to the files here and tells
//! Archestra, so the proposal's page shows it applied. A shared proposal
//! goes to its repo as a pull request instead, from the proposal's page.
//! The calls carry the device key of this computer, as the session uploads
//! do: a computer with none signs in first.

pub(crate) mod change;

use std::fmt::Write as _;
use std::path::Path;
use std::process::ExitCode;

use self::change::{ChangeError, Proposal};
use crate::contexts::{self, Context, ContextError};
use crate::sessions::api::{Api, ApiError};
use crate::sessions::device::{self, DeviceError};

/// What `archestra dreamer` does. An id may be the start of one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DreamerCommand {
    List,
    Show { id: String },
    Apply { id: String },
}

#[derive(Debug, thiserror::Error)]
pub enum DreamerError {
    #[error("archestra cannot find the home folder.")]
    NoHome,
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error(transparent)]
    Api(#[from] ApiError),
    #[error(transparent)]
    Device(#[from] DeviceError),
    #[error("archestra could not start: {0}")]
    Runtime(#[from] std::io::Error),
    #[error(
        "You have no personal proposal to apply whose id starts with {0}. Run `archestra dreamer list`."
    )]
    Unknown(String),
    #[error("More than one of your proposals has an id that starts with {0}. Give more of it.")]
    Ambiguous(String),
    #[error("{0}")]
    Change(String),
}

pub fn run(command: &DreamerCommand) -> Result<ExitCode, DreamerError> {
    let home = std::env::home_dir().ok_or(DreamerError::NoHome)?;
    let contexts = contexts::load(&home).ready()?;
    let context = contexts::current_of(&contexts)?.clone();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(run_in(&home, &context, command))
}

async fn run_in(
    home: &Path,
    context: &Context,
    command: &DreamerCommand,
) -> Result<ExitCode, DreamerError> {
    let api = Api::new(home, context)?;
    let proposals = proposals(home, &api).await?;
    match command {
        DreamerCommand::List => {
            print!("{}", list_text(&proposals));
            Ok(ExitCode::SUCCESS)
        }
        DreamerCommand::Show { id } => {
            print!("{}", show_text(find(&proposals, id)?));
            Ok(ExitCode::SUCCESS)
        }
        DreamerCommand::Apply { id } => apply(home, &api, find(&proposals, id)?).await,
    }
}

/// The proposals, signing this computer in first when it has no device
/// key, or when Archestra refuses the one it has.
async fn proposals(home: &Path, api: &Api) -> Result<Vec<Proposal>, DreamerError> {
    if !api.is_signed_in() {
        sign_in(home, api).await?;
        return Ok(api.dreamer_proposals().await?);
    }
    match api.dreamer_proposals().await {
        Err(ApiError::Refused(_)) => {
            sign_in(home, api).await?;
            Ok(api.dreamer_proposals().await?)
        }
        other => Ok(other?),
    }
}

async fn sign_in(home: &Path, api: &Api) -> Result<(), DreamerError> {
    let origin = crate::connect::remote::origin_of(api.base_url());
    if crate::grant::signed_in(home, &origin).is_none() {
        println!(
            "Sign this computer in to {} to read your proposals.",
            api.base_url()
        );
    }
    device::sign_in_here(home, api.base_url(), true).await?;
    Ok(())
}

/// Writes the change to the files here, then tells Archestra how it went.
async fn apply(home: &Path, api: &Api, proposal: &Proposal) -> Result<ExitCode, DreamerError> {
    let written = change::plan(home, proposal).and_then(|writes| {
        change::write(&writes).map_err(|error| ChangeError::Read {
            path: proposal.target.clone(),
            reason: error.to_string(),
        })?;
        Ok(writes)
    });
    match written {
        Ok(writes) => {
            println!("Applied the {} to {}.", kind(proposal), proposal.target);
            for write in writes.iter().skip(1) {
                println!("Wrote {}.", crate::agent_files::tilde(home, &write.path));
            }
            if let Err(error) = api.put_dreamer_apply(&proposal.id, None).await {
                eprintln!("archestra could not tell Archestra that it is applied: {error}");
            }
            Ok(ExitCode::SUCCESS)
        }
        Err(error) => {
            let reason = error.to_string();
            if let Err(report) = api.put_dreamer_apply(&proposal.id, Some(&reason)).await {
                eprintln!("archestra could not tell Archestra that it failed: {report}");
            }
            Err(DreamerError::Change(format!(
                "The proposal was not applied: {reason}"
            )))
        }
    }
}

/// The proposal whose id is `id` or starts with it.
fn find<'a>(proposals: &'a [Proposal], id: &str) -> Result<&'a Proposal, DreamerError> {
    let id = id.trim().to_lowercase();
    let found: Vec<&Proposal> = proposals
        .iter()
        .filter(|proposal| !id.is_empty() && proposal.id.starts_with(&id))
        .collect();
    match found.as_slice() {
        [one] => Ok(one),
        [] => Err(DreamerError::Unknown(id)),
        _ => Err(DreamerError::Ambiguous(id)),
    }
}

/// The words for the kind of change, as the Dreamer page says them.
fn kind(proposal: &Proposal) -> &str {
    match proposal.change_kind.as_str() {
        "rule" => "rule",
        "skill_edit" => "skill edit",
        "new_skill" => "new skill",
        other => other,
    }
}

/// The line of the proposal in the menu of the tray icon:
/// `rule to ~/.claude/CLAUDE.md`.
pub(crate) fn menu_label(proposal: &Proposal) -> String {
    format!("{} to {}", kind(proposal), proposal.target)
}

/// `3f2a9c1e  rule to ~/.claude/CLAUDE.md, from 3 of 12 sessions`.
fn head_line(proposal: &Proposal, id: &str) -> String {
    format!(
        "{id}  {} to {}, from {} of {} sessions",
        kind(proposal),
        proposal.target,
        proposal.sessions_n,
        proposal.sessions_m
    )
}

fn short_id(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

fn list_text(proposals: &[Proposal]) -> String {
    if proposals.is_empty() {
        return "You have no personal proposals to apply.\n".to_owned();
    }
    let mut text = String::new();
    let count = match proposals.len() {
        1 => "1 personal proposal".to_owned(),
        n => format!("{n} personal proposals"),
    };
    let _ = writeln!(text, "{count} to apply:");
    for proposal in proposals {
        let _ = writeln!(text, "\n{}", head_line(proposal, short_id(&proposal.id)));
        let _ = writeln!(text, "  Why: {}", proposal.why);
        let _ = writeln!(text, "  Page: {}", proposal.url);
        if let Some(error) = failed(proposal) {
            let _ = writeln!(text, "  The last apply failed: {error}");
        }
    }
    let _ = writeln!(
        text,
        "\nSee a change with `archestra dreamer show <id>`, and write it to your files with `archestra dreamer apply <id>`."
    );
    text
}

fn show_text(proposal: &Proposal) -> String {
    let mut text = String::new();
    let _ = writeln!(text, "{}", head_line(proposal, &proposal.id));
    let _ = writeln!(text, "Why: {}", proposal.why);
    let _ = writeln!(text, "Page: {}", proposal.url);
    if let Some(error) = failed(proposal) {
        let _ = writeln!(text, "The last apply failed: {error}");
    }
    let total = proposal.edits.len();
    for (index, edit) in proposal.edits.iter().enumerate() {
        let what = if edit.old.is_empty() {
            "add at the end"
        } else {
            "replace"
        };
        let _ = writeln!(text, "\nEdit {} of {total}, {what}:", index + 1);
        for line in edit.old.lines() {
            let _ = writeln!(text, "- {line}");
        }
        for line in edit.new.lines() {
            let _ = writeln!(text, "+ {line}");
        }
    }
    for reference in &proposal.references {
        let _ = writeln!(text, "\nreferences/{}:", reference.file);
        for line in reference.text.lines() {
            let _ = writeln!(text, "+ {line}");
        }
    }
    let _ = writeln!(
        text,
        "\nWrite it to your files with `archestra dreamer apply {}`.",
        short_id(&proposal.id)
    );
    text
}

fn failed(proposal: &Proposal) -> Option<&str> {
    let apply = proposal.apply.as_ref()?;
    (apply.state == "failed").then(|| apply.error.as_deref().unwrap_or("no reason given"))
}

#[cfg(test)]
mod tests {
    use super::change::{Apply, Edit};
    use super::*;

    fn proposal(id: &str) -> Proposal {
        Proposal {
            id: id.into(),
            change_kind: "rule".into(),
            target: "~/.claude/CLAUDE.md".into(),
            why: "Pushes went out unasked.".into(),
            edits: vec![
                Edit {
                    old: "- Be brief.".into(),
                    new: "- Be brief and plain.".into(),
                },
                Edit {
                    old: String::new(),
                    new: "- Ask before you push.\n".into(),
                },
            ],
            references: Vec::new(),
            sessions_n: 3,
            sessions_m: 12,
            url: format!("https://archestra.example/dreamer/proposals/{id}"),
            apply: None,
        }
    }

    #[test]
    fn the_list_says_each_change_why_and_how_to_apply_it() {
        let mut failed = proposal("7b0c55aa-0000-4000-8000-000000000002");
        failed.apply = Some(Apply {
            state: "failed".into(),
            error: Some("~/.claude/CLAUDE.md does not exist.".into()),
        });
        let text = list_text(&[proposal("3f2a9c1e-0000-4000-8000-000000000001"), failed]);
        assert_eq!(
            text,
            "2 personal proposals to apply:\n\
             \n\
             3f2a9c1e  rule to ~/.claude/CLAUDE.md, from 3 of 12 sessions\n  \
             Why: Pushes went out unasked.\n  \
             Page: https://archestra.example/dreamer/proposals/3f2a9c1e-0000-4000-8000-000000000001\n\
             \n\
             7b0c55aa  rule to ~/.claude/CLAUDE.md, from 3 of 12 sessions\n  \
             Why: Pushes went out unasked.\n  \
             Page: https://archestra.example/dreamer/proposals/7b0c55aa-0000-4000-8000-000000000002\n  \
             The last apply failed: ~/.claude/CLAUDE.md does not exist.\n\
             \n\
             See a change with `archestra dreamer show <id>`, and write it to your files with `archestra dreamer apply <id>`.\n"
        );
        assert_eq!(list_text(&[]), "You have no personal proposals to apply.\n");
    }

    #[test]
    fn show_prints_each_edit_as_lines_taken_out_and_put_in() {
        let text = show_text(&proposal("3f2a9c1e-0000-4000-8000-000000000001"));
        assert!(
            text.ends_with(
                "Edit 1 of 2, replace:\n- - Be brief.\n+ - Be brief and plain.\n\
                 \nEdit 2 of 2, add at the end:\n+ - Ask before you push.\n\
                 \nWrite it to your files with `archestra dreamer apply 3f2a9c1e`.\n"
            ),
            "{text}"
        );
    }

    #[test]
    fn an_id_may_be_its_start_when_only_one_proposal_has_it() {
        let proposals = [
            proposal("3f2a9c1e-0000-4000-8000-000000000001"),
            proposal("3f2b0000-0000-4000-8000-000000000002"),
        ];
        assert_eq!(find(&proposals, "3F2A").unwrap().id, proposals[0].id);
        assert!(matches!(
            find(&proposals, "3f2"),
            Err(DreamerError::Ambiguous(_))
        ));
        assert!(matches!(
            find(&proposals, "ffff"),
            Err(DreamerError::Unknown(_))
        ));
        assert!(matches!(
            find(&proposals, ""),
            Err(DreamerError::Unknown(_))
        ));
    }
}
