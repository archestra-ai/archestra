//! The run's outputs: `report.json` (numbers and every sink outcome), `report.html` (the same,
//! to read) and `proposals.md` (the routed proposals with the highest weight, as diffs to
//! eyeball).

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use dreamer_core::fit::Edit;
use dreamer_core::sink::Routed;
use serde::Serialize;

use crate::artifacts::write_atomic;
use crate::llm::{Stage, StageStats};
use crate::pipeline::{Models, RunResult};

pub const REPORT_JSON: &str = "report.json";
pub const REPORT_HTML: &str = "report.html";
pub const PROPOSALS_MD: &str = "proposals.md";

pub struct Written {
    pub json: PathBuf,
    pub html: PathBuf,
    pub markdown: PathBuf,
}

#[derive(Serialize)]
struct ModelNames<'a> {
    miner: &'a str,
    grouper: &'a str,
    curator: &'a str,
}

#[derive(Serialize)]
struct Report<'a> {
    models: ModelNames<'a>,
    stages: &'a BTreeMap<Stage, StageStats>,
    /// The calls' cost at the models' list prices.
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
        models: ModelNames {
            miner: &models.miner,
            grouper: &models.grouper,
            curator: &models.curator,
        },
        stages,
        total_cost_usd: crate::llm::total_cost(stages),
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

fn markdown(run: &RunResult, top: usize) -> String {
    let mut routed: Vec<&Routed> = run.scopes.iter().flat_map(|s| &s.log.routed).collect();
    routed.sort_by(|a, b| b.weight.value().total_cmp(&a.weight.value()));
    let mut md = String::from("# Dreamer proposals\n\n");
    if routed.is_empty() {
        md.push_str("No proposal was routed.\n");
    }
    for (n, r) in routed.iter().take(top).enumerate() {
        let _ = writeln!(
            md,
            "## {}. {:?} -> `{}`\n\nw = {:.3}, B = {} lines, audience {:?}, support {}/{}, insights {}\n",
            n + 1,
            r.change,
            r.destination,
            r.weight.value(),
            r.budget.0,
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
        if !r.grounding.is_empty() {
            let facts: Vec<String> = r
                .grounding
                .iter()
                .map(|g| format!("`{}`", g.value))
                .collect();
            let _ = writeln!(md, "Grounding: {}\n", facts.join(", "));
        }
        md.push_str("```diff\n");
        for edit in &r.edits {
            match edit {
                Edit::Replace { anchor, with } => {
                    push_lines(&mut md, '-', anchor);
                    push_lines(&mut md, '+', with);
                }
                Edit::Append { text } => push_lines(&mut md, '+', text),
            }
            md.push_str("@@\n");
        }
        md.push_str("```\n\n");
    }
    md
}

fn push_lines(md: &mut String, sign: char, text: &str) {
    for line in text.lines() {
        md.push(sign);
        md.push_str(line);
        md.push('\n');
    }
}
