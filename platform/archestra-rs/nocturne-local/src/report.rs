//! The run's outputs: `report.json` (numbers and every sink outcome), `report.html` (the same,
//! to read) and `proposals.md` (the routed proposals first in the review order, as diffs to
//! eyeball).

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use nocturne_core::InsightKind;
use nocturne_core::fit::Edit;
use serde::Serialize;

use crate::artifacts::write_atomic;
use crate::host::Proposal;
use crate::llm::{Stage, StageStats, run_cost};
use crate::pipeline::{InsightSummary, Models, RunResult};
use nocturne_core::decisions::{ReviewKey, review_order};

pub const REPORT_JSON: &str = "report.json";
pub const REPORT_HTML: &str = "report.html";
pub const PROPOSALS_MD: &str = "proposals.md";

pub struct Written {
    pub json: PathBuf,
    pub html: PathBuf,
    pub markdown: PathBuf,
}

#[derive(Serialize)]
struct Report<'a> {
    /// The run's folder name, `run-<UTC time>-<id>`.
    run_folder: &'a str,
    models: &'a Models,
    stages: &'a BTreeMap<Stage, StageStats>,
    /// The calls' cost at the models' list prices, the decision calls' known cost included.
    total_cost_usd: f64,
    #[serde(flatten)]
    run: &'a RunResult,
}

pub fn write(
    out: &Path,
    models: &Models,
    stages: &BTreeMap<Stage, StageStats>,
    run: &RunResult,
    top: usize,
) -> std::io::Result<Written> {
    let report = Report {
        run_folder: out.file_name().and_then(|n| n.to_str()).unwrap_or_default(),
        models,
        stages,
        total_cost_usd: run_cost(stages, run.decisions.as_ref().map(|d| &d.spend)).unwrap_or(0.0),
        run,
    };
    let value = serde_json::to_value(&report).map_err(std::io::Error::other)?;
    let written = Written {
        json: out.join(REPORT_JSON),
        html: out.join(REPORT_HTML),
        markdown: out.join(PROPOSALS_MD),
    };
    let json = serde_json::to_string_pretty(&value).map_err(std::io::Error::other)?;
    write_atomic(&written.json, (json + "\n").as_bytes())?;
    write_atomic(&written.html, crate::html::render(&value).as_bytes())?;
    write_atomic(&written.markdown, markdown(run, top).as_bytes())?;
    Ok(written)
}

/// Renders a written `report.json` again, with no model call: for a report an older viewer drew.
pub fn render(json: &Path, html: &Path) -> std::io::Result<()> {
    let mut value: serde_json::Value =
        serde_json::from_slice(&std::fs::read(json)?).map_err(std::io::Error::other)?;
    // A report from before `run_folder` was recorded sits in its run's folder.
    let folder = json
        .parent()
        .and_then(Path::file_name)
        .and_then(|n| n.to_str());
    if let (Some(report), Some(folder)) = (value.as_object_mut(), folder) {
        report.entry("run_folder").or_insert_with(|| folder.into());
    }
    write_atomic(html, crate::html::render(&value).as_bytes())
}

fn markdown(run: &RunResult, top: usize) -> String {
    let mut listed: Vec<(ReviewKey<usize>, &Proposal)> = run
        .scopes
        .iter()
        .flat_map(|s| &s.log.routed)
        .enumerate()
        .map(|(id, p)| {
            let key = ReviewKey {
                review_score: p.decision_score.as_ref().map(|s| s.review_score),
                weight: Some(p.routed.weight.value()),
                support_pieces: p.routed.support.supporting,
                id,
            };
            (key, p)
        })
        .collect();
    listed.sort_by(|a, b| review_order(&a.0, &b.0));
    let insights: BTreeMap<&str, &InsightSummary> =
        run.insights.iter().map(|i| (i.id.as_str(), i)).collect();
    let mut md = String::from("# Nocturne proposals\n\n");
    if listed.is_empty() {
        md.push_str("No proposal was routed.\n");
    }
    for (n, (_, p)) in listed.iter().take(top).enumerate() {
        let r = &p.routed;
        let score = p.decision_score.as_ref().map_or_else(String::new, |s| {
            format!(", review score {:.3}", s.review_score)
        });
        let _ = writeln!(
            md,
            "## {}. {:?} -> `{}`\n\nw = {:.3}{score}, B = {}, audience {:?}, support {}/{}, insights {}\n",
            n + 1,
            r.change,
            r.destination,
            r.weight.value(),
            r.budget_tokens
                .map_or_else(|| "no limit".to_owned(), |b| format!("{} tokens", b.0)),
            r.audience,
            r.support.supporting,
            r.support.eligible,
            r.insight_ids
                .iter()
                .map(|i| i.0.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        );
        let _ = writeln!(md, "{}\n", r.rationale.trim());
        let cited: Vec<&InsightSummary> = r
            .insight_ids
            .iter()
            .filter_map(|id| insights.get(id.0.as_str()).copied())
            .collect();
        for i in &cited {
            push_insight(&mut md, i);
        }
        if !cited.is_empty() {
            md.push('\n');
        }
        if !r.grounding.is_empty() {
            let facts: Vec<String> = r
                .grounding
                .iter()
                .map(|g| format!("`{}`", g.value))
                .collect();
            let _ = writeln!(md, "Grounding: {}\n", facts.join(", "));
        }
        if let Some(h) = &r.handoff {
            let _ = writeln!(
                md,
                "**Handoff to {:?}: {}**\n\nProblem: {}\n\nRecommended action: {}\n\nDone when: {}\n",
                h.owner,
                h.title.trim(),
                h.problem.trim(),
                h.recommended_action.trim(),
                h.done_condition.trim()
            );
            if let Some(p) = &h.policy {
                let _ = writeln!(
                    md,
                    "```toml\n{}\n```\n\nStopped now:\n\n```\n{}\n```\n\nStill allowed:\n\n```\n{}\n```\n",
                    p.rules.trim(),
                    p.risk.trim(),
                    p.allowed.trim()
                );
            }
            continue;
        }
        push_diff(&mut md, &r.destination.to_string(), &r.edits);
        for f in &r.additional_files {
            push_diff(&mut md, &f.destination.to_string(), &f.edits);
        }
    }
    md
}

fn push_diff(md: &mut String, file: &str, edits: &[Edit]) {
    let _ = writeln!(md, "`{file}`\n");
    md.push_str("```diff\n");
    for edit in edits {
        match edit {
            Edit::Replace { anchor, with } => {
                push_lines(md, '-', anchor);
                push_lines(md, '+', with);
            }
            Edit::Append { text } => push_lines(md, '+', text),
        }
        md.push_str("@@\n");
    }
    md.push_str("```\n\n");
}

/// `- I001 (problem; 2 sessions, 3 pieces): what`, then its description indented under it.
fn push_insight(md: &mut String, i: &InsightSummary) {
    let kind = match i.kind {
        InsightKind::Problem => "problem",
        InsightKind::Chore => "chore",
        InsightKind::Load => "load",
    };
    let _ = writeln!(
        md,
        "- {} ({kind}; {} sessions, {} pieces): {}",
        i.id, i.sessions, i.pieces, i.what
    );
    for line in i.description.lines().filter(|l| !l.trim().is_empty()) {
        let _ = writeln!(md, "  {}", line.trim_end());
    }
}

fn push_lines(md: &mut String, sign: char, text: &str) {
    for line in text.lines() {
        md.push(sign);
        md.push_str(line);
        md.push('\n');
    }
}
