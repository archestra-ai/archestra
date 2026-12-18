//! `archestra dreamer`: the person's personal Dreamer proposals, which
//! change their own files in the home folder (`~/.claude/CLAUDE.md`, a skill
//! in `~/.claude/skills`). `list` shows those not applied yet, `show` one
//! change in full, and `apply` writes it to the files here and tells
//! Archestra, so the proposal's page shows it applied. A shared proposal
//! goes to its repo as a pull request instead, from the proposal's page.
//! The calls carry the device key of this computer, as the session uploads
//! do: a computer with none signs in first.

pub(crate) mod change;
mod history;

use std::collections::HashMap;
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
    Show {
        id: String,
    },
    Apply {
        id: String,
    },
    /// `archestra dreamer tray-list`, for the tray icon: the proposals not
    /// applied yet as one line of JSON, `[{"label": …, "url": …}]`. It never
    /// signs in: with no device key, or when the ask fails, the list is
    /// empty. The device key is in the credential store of the system, which
    /// the tray icon does not read: it runs this.
    TrayList,
    /// `archestra dreamer watch`, for the tray icon: the long poll of the
    /// proposals whose Apply or Undo button was clicked, for as long as its
    /// stdin is open. Each that it applied prints a line `applied`.
    Watch,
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
    if *command == DreamerCommand::Watch {
        watch(&home);
    }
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
    if *command == DreamerCommand::TrayList {
        let lines: Vec<serde_json::Value> = match api.is_signed_in() {
            true => api.dreamer_proposals().await.unwrap_or_default(),
            false => Vec::new(),
        }
        .iter()
        .map(|proposal| serde_json::json!({ "label": menu_label(proposal), "url": proposal.url }))
        .collect();
        println!("{}", serde_json::Value::Array(lines));
        return Ok(ExitCode::SUCCESS);
    }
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
        DreamerCommand::TrayList | DreamerCommand::Watch => Ok(ExitCode::SUCCESS),
    }
}

/// The wait each poll of [`watch`] asks for; Archestra holds it for less,
/// below the timeout of its load balancer.
const WATCH_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
/// The pause before the next poll when there is nothing to poll, or the poll
/// or a report failed.
const WATCH_PAUSE: std::time::Duration = std::time::Duration::from_secs(15);

/// `archestra dreamer watch`: polls, with the current context of each turn,
/// until its stdin ends (the tray icon that started it ended). It does not
/// return. What it applied stays known between the polls ([`Handled`]), so
/// a report that did not reach Archestra never writes a change twice.
fn watch(home: &Path) -> ! {
    std::thread::spawn(|| {
        let mut sink = Vec::new();
        let _ = std::io::Read::read_to_end(&mut std::io::stdin(), &mut sink);
        std::process::exit(0);
    });
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        tracing::warn!("archestra cannot wait for Dreamer proposals");
        std::process::exit(1);
    };
    let mut handled = Handled::default();
    loop {
        match runtime.block_on(watch_once(home, &mut handled)) {
            Watched::Applied => {
                println!("applied");
                let _ = std::io::Write::flush(&mut std::io::stdout());
            }
            Watched::Nothing => {}
            Watched::Pause => std::thread::sleep(WATCH_PAUSE),
        }
    }
}

enum Watched {
    /// Proposals came and were applied (or failed), and reported.
    Applied,
    /// The wait ended with none.
    Nothing,
    /// No signed-in context, or the poll or a report failed.
    Pause,
}

async fn watch_once(home: &Path, handled: &mut Handled) -> Watched {
    let Some(context) = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.current().cloned())
    else {
        return Watched::Pause;
    };
    let Ok(api) = Api::new(home, &context) else {
        return Watched::Pause;
    };
    if !api.is_signed_in() {
        return Watched::Pause;
    }
    match api.dreamer_waiting(WATCH_WAIT).await {
        Ok(proposals) if proposals.is_empty() => Watched::Nothing,
        Ok(proposals) => {
            if apply_waiting(home, &api, &proposals, handled).await {
                Watched::Applied
            } else {
                Watched::Pause
            }
        }
        Err(error) => {
            tracing::debug!(%error, "archestra could not wait for Dreamer proposals");
            Watched::Pause
        }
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
    match apply_and_report(home, api, proposal).await {
        Ok(applied) => {
            println!("Applied the {} to {}.", kind(proposal), proposal.target);
            for write in applied.writes.iter().skip(1) {
                println!("Wrote {}.", crate::agent_files::tilde(home, &write.path));
            }
            if let Some(commit) = applied.commit {
                println!(
                    "Kept as commit {commit} in {}.",
                    crate::agent_files::tilde(home, &crate::layout::dreamer_history_dir(home))
                );
            }
            Ok(ExitCode::SUCCESS)
        }
        Err(reason) => Err(DreamerError::Change(format!(
            "The proposal was not applied: {reason}"
        ))),
    }
}

/// What an apply wrote, and its commit in the history.
struct Applied {
    writes: Vec<change::Write>,
    commit: Option<String>,
}

/// Writes the change to the files here, keeps it in the history, and tells
/// Archestra how it went: the files written, or why nothing was. A history
/// or a report that fails is logged: the files stay as they are.
async fn apply_and_report(home: &Path, api: &Api, proposal: &Proposal) -> Result<Applied, String> {
    let written = change::plan(home, proposal).and_then(|writes| {
        let commit = write_with_history(home, proposal, &writes)?;
        Ok(Applied { writes, commit })
    });
    let reason = written.as_ref().err().map(ToString::to_string);
    if let Err(error) = api.put_dreamer_apply(&proposal.id, reason.as_deref()).await {
        tracing::warn!(%error, id = %proposal.id, "archestra could not tell Archestra how the apply went");
        eprintln!("archestra could not tell Archestra how the apply went: {error}");
    }
    written.map_err(|_| reason.unwrap_or_default())
}

/// Writes the files, between the two commits of the history: the person's
/// own edits before, the proposal after. Returns the proposal's commit.
fn write_with_history(
    home: &Path,
    proposal: &Proposal,
    writes: &[change::Write],
) -> Result<Option<String>, ChangeError> {
    let history = history::History::open(home)
        .and_then(|history| history.keep_edits(writes).map(|()| history))
        .inspect_err(|error| tracing::warn!(%error, "the Dreamer history did not keep the files"))
        .ok();
    change::write(writes).map_err(|error| ChangeError::Read {
        path: proposal.target.clone(),
        reason: error.to_string(),
    })?;
    let message = format!(
        "{} to {}\n\n{}\n\nProposal: {}",
        kind(proposal),
        proposal.target,
        proposal.why,
        proposal.url
    );
    Ok(history.and_then(|history| {
        history
            .keep_change(writes, &message)
            .inspect_err(
                |error| tracing::warn!(%error, "the Dreamer history did not keep the change"),
            )
            .ok()
            .flatten()
    }))
}

/// The applies this program made for the proposals that waited for it,
/// by proposal and the time of its click, with why one failed. A proposal
/// that comes again with the same click was written already: only how it
/// went is sent again, so a report that did not reach Archestra never
/// writes the change twice.
#[derive(Debug, Default)]
pub(crate) struct Handled(HashMap<(String, String), Option<String>>);

/// Applies or undoes the proposals that wait for this computer: their
/// Apply or Undo button on the page was clicked. The tray icon runs this as
/// soon as Archestra answers its long poll. False when a report did not
/// reach Archestra.
pub(crate) async fn apply_waiting(
    home: &Path,
    api: &Api,
    proposals: &[Proposal],
    handled: &mut Handled,
) -> bool {
    let mut reported = true;
    for proposal in proposals {
        let undo = proposal.undo_waits();
        if !undo && !proposal.waits() {
            continue;
        }
        let click = proposal
            .apply
            .as_ref()
            .map(|apply| format!("{} {}", apply.state, apply.updated_at))
            .unwrap_or_default();
        let key = (proposal.id.clone(), click);
        let outcome = match handled.0.get(&key) {
            Some(outcome) => outcome.clone(),
            None => {
                let outcome = if undo {
                    undo_with_history(home, proposal)
                } else {
                    change::plan(home, proposal)
                        .and_then(|writes| write_with_history(home, proposal, &writes))
                        .map(drop)
                        .map_err(|error| error.to_string())
                }
                .err();
                match &outcome {
                    None => {
                        tracing::info!(id = %proposal.id, target = %proposal.target, undo, "changed the files for a Dreamer proposal")
                    }
                    Some(reason) => {
                        tracing::warn!(id = %proposal.id, %reason, undo, "a Dreamer proposal was not changed")
                    }
                }
                handled.0.insert(key, outcome.clone());
                outcome
            }
        };
        let report = if undo {
            api.put_dreamer_undo(&proposal.id, outcome.as_deref()).await
        } else {
            api.put_dreamer_apply(&proposal.id, outcome.as_deref())
                .await
        };
        if let Err(error) = report {
            tracing::warn!(%error, id = %proposal.id, "archestra could not tell Archestra how it went");
            reported = false;
        }
    }
    reported
}

/// Undoes the proposal's last apply here, from the Dreamer history.
fn undo_with_history(home: &Path, proposal: &Proposal) -> Result<(), String> {
    let message = format!(
        "Undo {} to {}\n\nProposal: {}",
        kind(proposal),
        proposal.target,
        proposal.url
    );
    history::History::open(home)
        .map_err(|error| error.to_string())?
        .undo(&proposal.id, &message)
        .map_err(|error| error.to_string())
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

/// `3f2a9c1e  rule to ~/.claude/CLAUDE.md, from 3 of 12 pieces`.
fn head_line(proposal: &Proposal, id: &str) -> String {
    format!(
        "{id}  {} to {}, from {} of {} pieces",
        kind(proposal),
        proposal.target,
        proposal.support_pieces,
        proposal.corpus_pieces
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
            support_pieces: 3,
            corpus_pieces: 12,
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
            updated_at: String::new(),
        });
        let text = list_text(&[proposal("3f2a9c1e-0000-4000-8000-000000000001"), failed]);
        assert_eq!(
            text,
            "2 personal proposals to apply:\n\
             \n\
             3f2a9c1e  rule to ~/.claude/CLAUDE.md, from 3 of 12 pieces\n  \
             Why: Pushes went out unasked.\n  \
             Page: https://archestra.example/dreamer/proposals/3f2a9c1e-0000-4000-8000-000000000001\n\
             \n\
             7b0c55aa  rule to ~/.claude/CLAUDE.md, from 3 of 12 pieces\n  \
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

    /// A home folder with a current context for `url`, signed in with a
    /// device key, and an Archestra there that keeps each apply report.
    async fn signed_in_home() -> (tempfile::TempDir, Api, Reports) {
        use crate::bridge::config::{Config, ControlPlaneConfig};
        use axum::extract::{Path as UrlPath, State};
        use axum::routing::put;

        async fn report(
            State(reports): State<Reports>,
            UrlPath(id): UrlPath<String>,
            body: axum::body::Bytes,
        ) -> axum::Json<serde_json::Value> {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            reports.lock().unwrap().push((id, body));
            axum::Json(serde_json::json!({}))
        }

        async fn report_undo(
            State(reports): State<Reports>,
            UrlPath(id): UrlPath<String>,
            body: axum::body::Bytes,
        ) -> axum::Json<serde_json::Value> {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            reports.lock().unwrap().push((format!("undo {id}"), body));
            axum::Json(serde_json::Value::Null)
        }

        let reports = Reports::default();
        let app = axum::Router::new()
            .route("/api/dreamer-device/proposals/{id}/apply", put(report))
            .route("/api/dreamer-device/proposals/{id}/undo", put(report_undo))
            .with_state(reports.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let mut contexts = crate::contexts::Contexts::empty();
        let id = contexts.add(&url, Some("test"));
        contexts.current = Some(id.clone());
        let context = contexts.by_id_mut(&id).unwrap();
        context.bridge_config = Some(context.new_bridge_config());
        crate::contexts::save(dir.path(), &contexts).unwrap();
        let context = contexts.current().cloned().unwrap();
        let config = Config::new(ControlPlaneConfig {
            base_url: url,
            tunnel_id: "tunnel_t0".to_owned(),
            api_key: "key".to_owned(),
            grant: false,
        });
        let path = context.bridge_config_path(dir.path()).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        config.save(&path).unwrap();
        let api = Api::new(dir.path(), &context).unwrap();
        assert!(api.is_signed_in());
        (dir, api, reports)
    }

    type Reports = std::sync::Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>>;

    #[tokio::test]
    async fn the_tray_applies_what_waits_once_and_says_how_it_went_again_when_asked_again() {
        let (home, api, reports) = signed_in_home().await;
        let waits = |id: &str, edits: Vec<Edit>| Proposal {
            edits,
            apply: Some(Apply {
                state: "running".into(),
                error: None,
                updated_at: "2026-12-17T14:37:02.502Z".into(),
            }),
            ..proposal(id)
        };
        let applied = waits(
            "00000000-0000-4000-8000-000000000001",
            vec![Edit {
                old: String::new(),
                new: "- Ask before you push.\n".into(),
            }],
        );
        let gone = waits(
            "00000000-0000-4000-8000-000000000002",
            vec![Edit {
                old: "- Be brief.".into(),
                new: "- Be plain.".into(),
            }],
        );
        let not_asked = proposal("00000000-0000-4000-8000-000000000003");
        let all = [applied.clone(), gone.clone(), not_asked];
        let mut handled = Handled::default();
        let rules = home.path().join(".claude/CLAUDE.md");

        assert!(apply_waiting(home.path(), &api, &all, &mut handled).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        let done = (
            applied.id.clone(),
            serde_json::json!({"state": "done", "error": null}),
        );
        let failed = (
            gone.id.clone(),
            serde_json::json!({
                "state": "failed",
                "error": "~/.claude/CLAUDE.md no longer has the text that edit 1 replaces: - Be brief."
            }),
        );
        assert_eq!(*reports.lock().unwrap(), vec![done.clone(), failed.clone()]);

        // Archestra did not keep the reports: the same click comes again.
        // Only the reports go again; the rule is not added twice.
        assert!(apply_waiting(home.path(), &api, &all, &mut handled).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        assert_eq!(
            *reports.lock().unwrap(),
            vec![done.clone(), failed.clone(), done, failed]
        );
    }

    #[tokio::test]
    async fn the_tray_undoes_what_it_applied_when_undo_is_clicked() {
        let (home, api, reports) = signed_in_home().await;
        let rules = home.path().join(".claude/CLAUDE.md");
        std::fs::create_dir_all(rules.parent().unwrap()).unwrap();
        std::fs::write(&rules, "- Be brief.\n").unwrap();
        let asked = |state: &str, at: &str| Proposal {
            edits: vec![Edit {
                old: String::new(),
                new: "- Ask before you push.\n".into(),
            }],
            apply: Some(Apply {
                state: state.into(),
                error: None,
                updated_at: at.into(),
            }),
            ..proposal("00000000-0000-4000-8000-000000000001")
        };
        let mut handled = Handled::default();

        let apply = [asked("running", "2026-12-17T14:00:00.000Z")];
        assert!(apply_waiting(home.path(), &api, &apply, &mut handled).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Be brief.\n- Ask before you push.\n"
        );
        let undo = [asked("undoing", "2026-12-17T14:05:00.000Z")];
        assert!(apply_waiting(home.path(), &api, &undo, &mut handled).await);
        assert_eq!(std::fs::read_to_string(&rules).unwrap(), "- Be brief.\n");
        assert_eq!(
            reports.lock().unwrap().last().unwrap(),
            &(
                format!("undo {}", undo[0].id),
                serde_json::json!({"state": "done", "error": null})
            )
        );
    }
}
