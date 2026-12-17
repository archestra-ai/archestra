//! Renders a dreamer-local `report.json` into one self-contained HTML page.
//!
//! It reads a `serde_json::Value`, not the report structs, so the viewer tolerates partial or
//! older reports and the report types can evolve without touching it. Every report string goes
//! through `esc`; the only script is static and reads the DOM, never embedded report data.

use std::collections::{BTreeMap, HashMap};
use std::fmt::{self, Write};

use serde_json::Value;

const STAGES: [&str; 3] = ["miner", "grouper", "curator"];
const DIFF_CONTEXT: usize = 3;

pub fn render(report: &Value) -> String {
    let mut out = String::new();
    // Writing into a String cannot fail, so the fmt::Result carries no information here.
    let _ = write_report(&mut out, report);
    out
}

// ---------------------------------------------------------------------------------------------
// Diff

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DiffKind {
    Hunk,
    Ctx,
    Add,
    Del,
}

impl DiffKind {
    fn class(self) -> &'static str {
        match self {
            Self::Hunk => "diff-hunk",
            Self::Ctx => "diff-ctx",
            Self::Add => "diff-add",
            Self::Del => "diff-del",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Self::Hunk => "",
            Self::Ctx => " ",
            Self::Add => "+",
            Self::Del => "-",
        }
    }
}

#[derive(Clone, Copy)]
enum Op {
    Eq(usize),
    Del(usize),
    Add(usize),
}

/// Unified diff body (no `---`/`+++` headers), hunked like `difflib.unified_diff`.
pub(crate) fn unified_diff(old: &[&str], new: &[&str], context: usize) -> Vec<(DiffKind, String)> {
    let ops = lcs_ops(old, new);
    let changed: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter(|(_, op)| !matches!(op, Op::Eq(_)))
        .map(|(i, _)| i)
        .collect();
    let (Some(&first), Some(&last)) = (changed.first(), changed.last()) else {
        return Vec::new();
    };

    // Changes closer than 2*context equal lines share a hunk, as in difflib.
    let mut groups: Vec<(usize, usize)> = vec![(first, first)];
    for &p in &changed[1..] {
        match groups.last_mut() {
            Some(g) if p - g.1 - 1 <= 2 * context => g.1 = p,
            _ => groups.push((p, p)),
        }
    }
    debug_assert_eq!(groups.last().map(|g| g.1), Some(last));

    // Line positions before each op, for the hunk headers.
    let mut pos = Vec::with_capacity(ops.len() + 1);
    let (mut o, mut n) = (0usize, 0usize);
    for op in &ops {
        pos.push((o, n));
        match op {
            Op::Eq(_) => {
                o += 1;
                n += 1;
            }
            Op::Del(_) => o += 1,
            Op::Add(_) => n += 1,
        }
    }
    pos.push((o, n));

    let mut lines = Vec::new();
    for (a, b) in groups {
        let start = a.saturating_sub(context);
        let end = (b + context + 1).min(ops.len());
        let (o0, n0) = pos[start];
        let (o1, n1) = pos[end];
        lines.push((
            DiffKind::Hunk,
            format!(
                "@@ -{} +{} @@",
                hunk_range(o0, o1 - o0),
                hunk_range(n0, n1 - n0)
            ),
        ));
        for op in &ops[start..end] {
            lines.push(match *op {
                Op::Eq(i) => (DiffKind::Ctx, old[i].to_owned()),
                Op::Del(i) => (DiffKind::Del, old[i].to_owned()),
                Op::Add(j) => (DiffKind::Add, new[j].to_owned()),
            });
        }
    }
    lines
}

fn hunk_range(start: usize, len: usize) -> String {
    match len {
        0 => format!("{start},0"),
        1 => format!("{}", start + 1),
        _ => format!("{},{len}", start + 1),
    }
}

/// Edit script from a suffix-LCS table; deletions come before additions on ties, like difflib.
fn lcs_ops(old: &[&str], new: &[&str]) -> Vec<Op> {
    let (h, w) = (old.len(), new.len());
    let mut dp = vec![vec![0u32; w + 1]; h + 1];
    for i in (0..h).rev() {
        for j in (0..w).rev() {
            dp[i][j] = if old[i] == new[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let mut ops = Vec::with_capacity(h + w);
    let (mut i, mut j) = (0, 0);
    while i < h || j < w {
        if i < h && j < w && old[i] == new[j] {
            ops.push(Op::Eq(i));
            i += 1;
            j += 1;
        } else if i < h && (j == w || dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push(Op::Del(i));
            i += 1;
        } else {
            ops.push(Op::Add(j));
            j += 1;
        }
    }
    ops
}

/// The lines one proposal edit contributes to the diff box.
pub(crate) fn edit_lines(edit: &Value) -> Vec<(DiffKind, String)> {
    if let Some(r) = edit.get("replace") {
        let (anchor, with) = (text(r, "anchor"), text(r, "with"));
        let old: Vec<&str> = anchor.lines().collect();
        let new: Vec<&str> = with.lines().collect();
        let mut lines = unified_diff(&old, &new, DIFF_CONTEXT);
        // `lines` drops a final newline: an edit that only adds or removes one shows as one.
        if lines.is_empty() && anchor != with {
            lines.push((DiffKind::Hunk, "@@ only line endings change @@".to_owned()));
        }
        lines
    } else if let Some(a) = edit.get("append") {
        std::iter::once((DiffKind::Hunk, "@@ append @@".to_owned()))
            .chain(
                text(a, "text")
                    .lines()
                    .map(|l| (DiffKind::Add, l.to_owned())),
            )
            .collect()
    } else {
        vec![(DiffKind::Ctx, edit.to_string())]
    }
}

// ---------------------------------------------------------------------------------------------
// Value access and formatting

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&#x27;"),
            c => o.push(c),
        }
    }
    o
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn num(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn display(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// A destination or target: `kind: path` when it names a path, else its compact JSON.
fn location(v: &Value) -> String {
    match (
        v.get("path").and_then(Value::as_str),
        v.get("kind").and_then(Value::as_str),
    ) {
        (Some(path), Some(kind)) => format!("{kind}: {path}"),
        (Some(path), None) => path.to_owned(),
        (None, _) => display(v),
    }
}

fn fmt_int(n: f64) -> String {
    let n = n.trunc() as i64;
    let digits = n.unsigned_abs().to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3 + 1);
    if n < 0 {
        out.push('-');
    }
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(' ');
        }
        out.push(c);
    }
    out
}

fn fmt_sec(ms: f64) -> String {
    let s = ms / 1000.0;
    if s < 60.0 {
        format!("{s:.1}s")
    } else {
        let total = s.round() as u64;
        format!("{}m {:02}s", total / 60, total % 60)
    }
}

fn pct(part: f64, whole: f64) -> f64 {
    if whole > 0.0 {
        part / whole * 100.0
    } else {
        0.0
    }
}

// ---------------------------------------------------------------------------------------------
// Report model gathered across scopes

struct Skip<'a> {
    category: &'a str,
    detail: &'a str,
}

struct Gathered<'a> {
    routed: Vec<&'a Value>,
    rejected: Vec<&'a Value>,
    abstained: Vec<&'a Value>,
    /// insight id -> 1-based routed proposal numbers.
    routed_by_insight: HashMap<&'a str, Vec<usize>>,
    skipped_by_insight: HashMap<&'a str, Skip<'a>>,
    skip_counts: BTreeMap<&'a str, usize>,
}

fn gather(scopes: &[Value]) -> Gathered<'_> {
    let mut g = Gathered {
        routed: Vec::new(),
        rejected: Vec::new(),
        abstained: Vec::new(),
        routed_by_insight: HashMap::new(),
        skipped_by_insight: HashMap::new(),
        skip_counts: BTreeMap::new(),
    };
    for sc in scopes {
        for p in list(sc, "routed") {
            g.routed.push(p);
            let n = g.routed.len();
            for iid in list(p, "insight_ids").iter().filter_map(Value::as_str) {
                g.routed_by_insight.entry(iid).or_default().push(n);
            }
        }
        // A later scope that took an insight up again has the last word on it.
        for s in list(sc, "skipped") {
            let category = text(s, "category");
            g.skipped_by_insight.insert(
                text(s, "insight_id"),
                Skip {
                    category,
                    detail: text(s, "detail"),
                },
            );
        }
        g.rejected.extend(list(sc, "rejected"));
        g.abstained.extend(list(sc, "abstained"));
    }
    g.skipped_by_insight
        .retain(|iid, _| !g.routed_by_insight.contains_key(iid));
    for skip in g.skipped_by_insight.values() {
        *g.skip_counts.entry(skip.category).or_default() += 1;
    }
    g
}

// ---------------------------------------------------------------------------------------------
// Sections

fn write_report(out: &mut String, report: &Value) -> fmt::Result {
    let scopes = list(report, "scopes");
    let g = gather(scopes);
    let scope_names: Vec<String> = scopes.iter().map(|s| esc(text(s, "scope"))).collect();

    write!(
        out,
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\" />\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n\
         <title>Dreamer replay report</title>\n<style>{CSS}</style>\n</head>\n<body>\n<div class=\"wrap\">\n\
         <h1>Dreamer replay report</h1>\n<div class=\"sub\">Scopes: <span class=\"mono\">{}</span></div>\n",
        scope_names.join(", ")
    )?;
    write_kpis(out, report, &g)?;
    write_models(out, report)?;
    write_repos(out, report)?;
    write_stages(out, report)?;
    write_counts(out, report)?;
    write_routed(out, &g)?;
    write_outcomes(out, "Rejected", "badge-err", &g.rejected)?;
    write_outcomes(out, "Abstained", "badge-warn", &g.abstained)?;
    write_skips(out, &g)?;
    write_insights(out, report, &g)?;
    write_scopes(out, report, scopes)?;
    writeln!(out, "</div>\n<script>{JS}</script>\n</body>\n</html>")
}

fn write_kpis(out: &mut String, report: &Value, g: &Gathered) -> fmt::Result {
    let total = num(report, "total_cost_usd");
    let curator = report
        .get("stages")
        .and_then(|s| s.get("curator"))
        .map_or(0.0, |c| num(c, "cost_usd"));
    let skipped: usize = g.skip_counts.values().sum();
    writeln!(
        out,
        "<div class=\"kpi-grid\">\
         <div class=\"kpi\"><div class=\"kpi-label\">Total cost</div><div class=\"kpi-val\">${total:.3}</div>\
         <div class=\"kpi-sub\">curator ${curator:.3}</div></div>\
         <div class=\"kpi\"><div class=\"kpi-label\">Insights</div><div class=\"kpi-val\">{}</div>\
         <div class=\"kpi-sub\">{skipped} skipped</div></div>\
         <div class=\"kpi\"><div class=\"kpi-label\">Routed</div><div class=\"kpi-val ok\">{}</div>\
         <div class=\"kpi-sub\">{} rejected · {} abstained</div></div></div>",
        list(report, "insights").len(),
        g.routed.len(),
        g.rejected.len(),
        g.abstained.len(),
    )
}

fn write_models(out: &mut String, report: &Value) -> fmt::Result {
    let models = report.get("models").unwrap_or(&Value::Null);
    out.push_str("<section><h2>Models</h2><div class=\"kv-grid\">");
    for stage in STAGES {
        write!(
            out,
            "<div class=\"kv\"><span class=\"badge stage-{stage}\">{stage}</span> <span class=\"mono\">{}</span></div>",
            esc(&models.get(stage).map_or_else(|| "-".to_owned(), display))
        )?;
    }
    out.push_str("</div></section>\n");
    Ok(())
}

fn write_repos(out: &mut String, report: &Value) -> fmt::Result {
    let repos = list(report, "repos");
    if repos.is_empty() {
        return Ok(());
    }
    out.push_str(
        "<section><h2>Repositories</h2><div class=\"card tight\"><table><thead><tr>\
         <th>Repository</th><th>Ref</th><th>Commit</th></tr></thead><tbody>",
    );
    for r in repos {
        write!(
            out,
            "<tr><td class=\"mono\">{}</td><td class=\"mono\">{}</td><td class=\"mono\">{}</td></tr>",
            esc(&display(r.get("repo").unwrap_or(&Value::Null))),
            esc(text(r, "ref")),
            esc(text(r, "commit")),
        )?;
    }
    out.push_str("</tbody></table></div></section>\n");
    Ok(())
}

fn write_stages(out: &mut String, report: &Value) -> fmt::Result {
    let stages = report.get("stages").unwrap_or(&Value::Null);
    let total = num(report, "total_cost_usd");
    out.push_str(
        "<section><h2>Stages and cost</h2><div class=\"card tight\"><table><thead><tr>\
         <th>Stage</th><th class=\"num\">Calls</th><th class=\"num\">Input tok</th>\
         <th class=\"num\">Output tok</th><th class=\"num\">Cached</th><th class=\"num\">Cache write</th>\
         <th class=\"num\">Latency</th><th class=\"num\">Cost</th><th>Share</th></tr></thead><tbody>",
    );
    for stage in STAGES {
        let st = stages.get(stage).unwrap_or(&Value::Null);
        let cost = num(st, "cost_usd");
        let share = pct(cost, total);
        let input = num(st, "input_tokens");
        let cached = num(st, "cached_input_tokens");
        let failed = num(st, "failed_calls");
        let uncosted = num(st, "calls_without_cost");
        let mut calls = fmt_int(num(st, "calls"));
        if failed > 0.0 {
            write!(
                calls,
                " <span class=\"warn\">({} failed)</span>",
                fmt_int(failed)
            )?;
        }
        let mut cost_cell = format!("${cost:.3}");
        if uncosted > 0.0 {
            write!(
                cost_cell,
                " <span class=\"warn\">({} unpriced)</span>",
                fmt_int(uncosted)
            )?;
        }
        let cache_warn = if cached == 0.0 && input > 0.0 {
            " warn"
        } else {
            ""
        };
        write!(
            out,
            "<tr><td><span class=\"badge stage-{stage}\">{stage}</span></td>\
             <td class=\"num\">{calls}</td><td class=\"num\">{}</td><td class=\"num\">{}</td>\
             <td class=\"num{cache_warn}\">{} ({:.0}%)</td><td class=\"num\">{}</td>\
             <td class=\"num\">{}</td><td class=\"num strong\">{cost_cell}</td>\
             <td class=\"share\"><div class=\"bar-bg\"><div class=\"bar-fill stage-bar-{stage}\" style=\"width:{share:.1}%\"></div></div>\
             <div class=\"bar-label\">{share:.1}%</div></td></tr>",
            fmt_int(input),
            fmt_int(num(st, "output_tokens")),
            fmt_int(cached),
            pct(cached, input),
            fmt_int(num(st, "cache_write_tokens")),
            fmt_sec(num(st, "latency_ms")),
        )?;
    }
    out.push_str("</tbody></table></div></section>\n");
    Ok(())
}

fn write_counts(out: &mut String, report: &Value) -> fmt::Result {
    let Some(counts) = report.get("counts").and_then(Value::as_object) else {
        return Ok(());
    };
    out.push_str("<section><h2>Counts</h2><div class=\"kpi-grid\">");
    for (k, v) in counts {
        if let Some(n) = v.as_f64() {
            write!(
                out,
                "<div class=\"kpi\"><div class=\"kpi-label\">{}</div><div class=\"kpi-val\">{}</div></div>",
                esc(&k.replace('_', " ")),
                fmt_int(n)
            )?;
        }
    }
    out.push_str("</div></section>\n");
    Ok(())
}

fn write_diff(out: &mut String, edits: &[Value]) -> fmt::Result {
    if edits.is_empty() {
        return Ok(());
    }
    out.push_str("<div class=\"diff-box\">");
    for (kind, line) in edits.iter().flat_map(edit_lines) {
        write!(
            out,
            "<div class=\"diff-line {}\">{}{}</div>",
            kind.class(),
            kind.prefix(),
            esc(&line)
        )?;
    }
    out.push_str("</div>");
    Ok(())
}

fn write_routed(out: &mut String, g: &Gathered) -> fmt::Result {
    write!(
        out,
        "<section><h2>Routed proposals ({})</h2>",
        g.routed.len()
    )?;
    if g.routed.is_empty() {
        out.push_str("<div class=\"card muted\">No routed proposals.</div>");
    }
    for (idx, p) in g.routed.iter().enumerate().map(|(i, p)| (i + 1, *p)) {
        let support = p.get("support").unwrap_or(&Value::Null);
        write!(
            out,
            "<div class=\"card\" id=\"prop-{idx}\"><div class=\"prop-header\"><div>\
             <span class=\"badge badge-ok\">#{idx}</span> \
             <span class=\"badge badge-kind\">{}</span> <span class=\"badge badge-aud\">{}</span>\
             <span class=\"prop-target mono\">{}</span></div><div class=\"prop-metrics\">\
             <span>w = <b>{:.3}</b></span><span>B = <b>{}</b> lines</span>\
             <span>support = <b>{}/{}</b></span>",
            esc(&display(p.get("change").unwrap_or(&Value::Null))),
            esc(&display(p.get("audience").unwrap_or(&Value::Null))),
            esc(&location(p.get("destination").unwrap_or(&Value::Null))),
            num(p, "weight"),
            fmt_int(num(p, "budget")),
            fmt_int(num(support, "supporting")),
            fmt_int(num(support, "eligible")),
        )?;
        if let Some(fit) = p.get("fit").and_then(Value::as_object) {
            for (k, v) in fit {
                write!(out, "<span>{} = <b>{}</b></span>", esc(k), esc(&display(v)))?;
            }
        }
        out.push_str("</div></div>");

        let meta = [
            ("repo", text(p, "canonical_repo")),
            ("skill", text(p, "skill")),
        ];
        for (label, value) in meta.iter().filter(|(_, v)| !v.is_empty()) {
            write!(
                out,
                "<div class=\"meta-row\"><span class=\"meta-label\">{label}</span><span class=\"mono\">{}</span></div>",
                esc(value)
            )?;
        }
        write!(
            out,
            "<p class=\"rationale\">{}</p>",
            esc(text(p, "rationale"))
        )?;

        out.push_str("<div class=\"meta-row\"><span class=\"meta-label\">insights</span>");
        for iid in list(p, "insight_ids").iter().map(display) {
            let iid = esc(&iid);
            write!(out, "<a class=\"id-pill\" href=\"#ins-{iid}\">{iid}</a>")?;
        }
        out.push_str("</div><div class=\"meta-row\"><span class=\"meta-label\">grounding</span>");
        for gr in list(p, "grounding") {
            write!(
                out,
                "<span class=\"chip\"><span class=\"chip-k\">{}</span> {}</span>",
                esc(text(gr, "kind")),
                esc(&display(gr.get("value").unwrap_or(&Value::Null)))
            )?;
        }
        out.push_str("</div>");

        write_diff(out, list(p, "edits"))?;

        let refs = list(p, "references");
        if !refs.is_empty() {
            write!(
                out,
                "<details><summary>References ({})</summary>",
                refs.len()
            )?;
            for r in refs {
                write!(
                    out,
                    "<div class=\"mono ref-file\">{}</div><pre class=\"ref-text\">{}</pre>",
                    esc(text(r, "file")),
                    esc(text(r, "text"))
                )?;
            }
            out.push_str("</details>");
        }

        let cites = list(p, "citations");
        write!(
            out,
            "<details><summary>Citations ({})</summary><table class=\"mini-table\"><thead><tr>\
             <th>Piece</th><th>Day</th><th>Hash</th></tr></thead><tbody>",
            cites.len()
        )?;
        for c in cites {
            let hash: String = text(c, "content_hash").chars().take(12).collect();
            write!(
                out,
                "<tr><td class=\"mono\">{}</td><td>{}</td><td class=\"mono\">{}</td></tr>",
                esc(&display(c.get("piece_key").unwrap_or(&Value::Null))),
                esc(&display(c.get("day").unwrap_or(&Value::Null))),
                esc(&hash)
            )?;
        }
        out.push_str("</tbody></table></details></div>");
    }
    out.push_str("</section>\n");
    Ok(())
}

fn write_outcomes(out: &mut String, title: &str, badge: &str, items: &[&Value]) -> fmt::Result {
    if items.is_empty() {
        return Ok(());
    }
    write!(out, "<section><h2>{title} ({})</h2>", items.len())?;
    for it in items {
        write!(
            out,
            "<div class=\"card\"><span class=\"badge {badge}\">{}</span> \
             <span class=\"badge badge-code mono\">{}</span> <span class=\"mono\">{}</span>\
             <p class=\"muted\">{}</p></div>",
            esc(&title.to_lowercase()),
            esc(text(it, "code")),
            esc(&location(it.get("target").unwrap_or(&Value::Null))),
            esc(text(it, "reason"))
        )?;
    }
    out.push_str("</section>\n");
    Ok(())
}

fn write_skips(out: &mut String, g: &Gathered) -> fmt::Result {
    if g.skip_counts.is_empty() {
        return Ok(());
    }
    out.push_str("<section><h2>Skips by category</h2><div class=\"kpi-grid\">");
    for (category, n) in &g.skip_counts {
        write!(
            out,
            "<div class=\"kpi\"><div class=\"kpi-label\">{}</div><div class=\"kpi-val\">{n}</div></div>",
            esc(&category.replace('_', " "))
        )?;
    }
    out.push_str("</div></section>\n");
    Ok(())
}

fn write_insights(out: &mut String, report: &Value, g: &Gathered) -> fmt::Result {
    let mut insights: Vec<&Value> = list(report, "insights").iter().collect();
    insights.sort_by(|a, b| num(b, "weight").total_cmp(&num(a, "weight")));
    let status_of = |iid: &str| match (
        g.routed_by_insight.contains_key(iid),
        g.skipped_by_insight.contains_key(iid),
    ) {
        (true, _) => "routed",
        (false, true) => "skipped",
        (false, false) => "none",
    };
    let count = |s: &str| {
        insights
            .iter()
            .filter(|i| status_of(text(i, "id")) == s)
            .count()
    };

    write!(
        out,
        "<section><h2>Insights ({total})</h2><div class=\"controls\">\
         <input type=\"search\" id=\"search\" placeholder=\"Filter insights\" />\
         <button class=\"pill-btn active\" data-filter=\"all\">all ({total})</button>\
         <button class=\"pill-btn\" data-filter=\"routed\">routed ({})</button>\
         <button class=\"pill-btn\" data-filter=\"skipped\">skipped ({})</button>\
         <button class=\"pill-btn\" data-filter=\"none\">none ({})</button></div>\
         <div class=\"card tight\"><table><thead><tr><th>ID</th><th>Kind</th><th>Weight</th>\
         <th class=\"num\">Budget</th><th class=\"num\">Sessions</th><th class=\"num\">Pieces</th>\
         <th class=\"num\">Days</th><th>Status</th><th>Insight and curator decision</th></tr></thead>\
         <tbody id=\"ins-body\">",
        count("routed"),
        count("skipped"),
        count("none"),
        total = insights.len(),
    )?;
    for ins in insights {
        let iid = text(ins, "id");
        let status = status_of(iid);
        let weight = num(ins, "weight");
        let badge = match status {
            "routed" => "badge-ok",
            "skipped" => "badge-warn",
            _ => "badge-kind",
        };
        write!(
            out,
            "<tr id=\"ins-{id}\" data-status=\"{status}\"><td class=\"mono\">{id}</td>\
             <td><span class=\"badge badge-kind\">{}</span></td>\
             <td class=\"nowrap\"><span class=\"w-bar\"><span class=\"w-fill\" style=\"width:{:.1}%\"></span></span>\
             <span class=\"mono\">{weight:.3}</span></td><td class=\"num mono\">{}</td>\
             <td class=\"num mono\">{}</td><td class=\"num mono\">{}</td><td class=\"num mono\">{}</td>\
             <td><span class=\"badge {badge}\">{status}</span></td><td><div>{}</div>",
            esc(match text(ins, "kind") {
                "" => "-",
                kind => kind,
            }),
            (weight * 100.0).clamp(0.0, 100.0),
            fmt_int(num(ins, "budget_lines")),
            fmt_int(num(ins, "sessions")),
            fmt_int(num(ins, "pieces")),
            fmt_int(num(ins, "days")),
            esc(text(ins, "what")),
            id = esc(iid),
        )?;
        let description = text(ins, "description");
        if !description.is_empty() {
            write!(out, "<div class=\"note pre\">{}</div>", esc(description))?;
        }
        let repo = text(ins, "canonical_repo");
        if !repo.is_empty() {
            write!(out, "<div class=\"note mono\">{}</div>", esc(repo))?;
        }
        if let Some(props) = g.routed_by_insight.get(iid) {
            out.push_str("<div class=\"routed-note\">in ");
            for n in props {
                write!(out, "<a href=\"#prop-{n}\">#{n}</a> ")?;
            }
            out.push_str("</div>");
        } else if let Some(skip) = g.skipped_by_insight.get(iid) {
            write!(
                out,
                "<div class=\"note\"><span class=\"badge badge-code\">{}</span> {}</div>",
                esc(skip.category),
                esc(skip.detail)
            )?;
        }
        out.push_str("</td></tr>");
    }
    out.push_str("</tbody></table></div></section>\n");
    Ok(())
}

fn write_scopes(out: &mut String, report: &Value, scopes: &[Value]) -> fmt::Result {
    if scopes.is_empty() {
        return Ok(());
    }
    let rule = text(report, "leftover_rule");
    out.push_str(
        "<section><h2>Scopes</h2><div class=\"card tight\"><table><thead><tr><th>Scope</th>\
         <th class=\"num\">Insights</th><th class=\"num\">Routed</th><th class=\"num\">Skipped</th>\
         <th class=\"num\">Rejected</th><th class=\"num\">Abstained</th><th class=\"num\">Carried</th>\
         <th>Failures</th></tr></thead><tbody>",
    );
    for sc in scopes {
        write!(
            out,
            "<tr><td class=\"mono\">{}</td><td class=\"num\">{}</td><td class=\"num\">{}</td>\
             <td class=\"num\">{}</td><td class=\"num\">{}</td><td class=\"num\">{}</td>\
             <td class=\"num\">{}</td><td>",
            esc(text(sc, "scope")),
            list(sc, "insights").len(),
            list(sc, "routed").len(),
            list(sc, "skipped").len(),
            list(sc, "rejected").len(),
            list(sc, "abstained").len(),
            list(sc, "carried").len(),
        )?;
        let failure = sc.get("failure").filter(|f| !f.is_null());
        for f in failure.into_iter().chain(list(sc, "failures")) {
            write!(out, "<div class=\"warn mono\">{}</div>", esc(&display(f)))?;
        }
        out.push_str("</td></tr>");
    }
    out.push_str("</tbody></table>");
    if !rule.is_empty() {
        write!(out, "<p class=\"muted\">{}</p>", esc(rule))?;
    }
    out.push_str("</div></section>\n");
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Static assets

const CSS: &str = r##"
:root { --bg:#0d1117; --surface:#161b22; --surface2:#1c222b; --border:#30363d; --text:#e6edf3;
  --muted:#8b949e; --accent:#58a6ff; --green:#3fb950; --green-bg:rgba(63,185,80,0.12); --red:#f85149;
  --red-bg:rgba(248,81,73,0.12); --amber:#d29922; --amber-bg:rgba(210,153,34,0.14); --purple:#bc8cff; }
* { box-sizing:border-box; }
body { margin:0; padding:28px 24px 64px; background:var(--bg); color:var(--text);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; font-size:14px; line-height:1.5; }
a { color:var(--accent); }
.wrap { max-width:1240px; margin:0 auto; }
h1 { font-size:24px; margin:0 0 4px; font-weight:650; letter-spacing:-0.02em; }
h2 { font-size:16px; margin:28px 0 12px; font-weight:600; }
.sub, .muted { color:var(--muted); font-size:13px; }
.sub { margin-bottom:20px; }
.mono { font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; font-size:12.5px; }
.nowrap { white-space:nowrap; }
.kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:22px; }
.kpi, .card { background:var(--surface); border:1px solid var(--border); border-radius:10px; }
.kpi { padding:14px 16px; }
.kpi-label { color:var(--muted); font-size:11.5px; text-transform:uppercase; letter-spacing:0.04em; }
.kpi-val { font-size:22px; font-weight:700; margin-top:4px; }
.kpi-val.ok { color:var(--green); }
.kpi-sub { color:var(--muted); font-size:12px; margin-top:2px; }
.kv-grid { display:flex; flex-wrap:wrap; gap:18px; }
.card { padding:16px 18px; margin-bottom:14px; }
.card.tight { padding:4px 12px; }
table { width:100%; border-collapse:collapse; }
th, td { text-align:left; padding:9px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
th { color:var(--muted); font-size:11.5px; text-transform:uppercase; letter-spacing:0.04em; font-weight:600; }
td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
td.share { width:160px; }
.strong { font-weight:650; }
.warn { color:var(--amber); font-weight:600; }
.badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:650; letter-spacing:0.02em; }
.stage-miner { background:rgba(88,166,255,0.16); color:var(--accent); }
.stage-grouper { background:rgba(188,140,255,0.16); color:var(--purple); }
.stage-curator { background:rgba(210,153,34,0.18); color:var(--amber); }
.badge-ok { background:var(--green-bg); color:var(--green); }
.badge-warn { background:var(--amber-bg); color:var(--amber); }
.badge-err { background:var(--red-bg); color:var(--red); }
.badge-kind { background:var(--surface2); color:var(--text); border:1px solid var(--border); }
.badge-aud { background:rgba(88,166,255,0.12); color:var(--accent); }
.badge-code { background:var(--surface2); color:var(--amber); }
.bar-bg { height:7px; background:var(--surface2); border-radius:4px; overflow:hidden; margin-top:5px; }
.bar-fill { height:100%; border-radius:4px; }
.stage-bar-miner { background:var(--accent); }
.stage-bar-grouper { background:var(--purple); }
.stage-bar-curator { background:var(--amber); }
.bar-label { font-size:11px; color:var(--muted); text-align:right; margin-top:2px; }
.prop-header { display:flex; flex-wrap:wrap; justify-content:space-between; gap:10px; align-items:center; margin-bottom:10px; }
.prop-target { margin-left:8px; color:var(--accent); font-weight:600; }
.prop-metrics { display:flex; flex-wrap:wrap; gap:14px; color:var(--muted); font-size:12.5px; }
.prop-metrics b { color:var(--text); }
.rationale { margin:8px 0 12px; }
.meta-row { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:8px; }
.meta-label { color:var(--muted); font-size:12px; margin-right:4px; }
.chip { display:inline-flex; align-items:center; gap:5px; padding:2px 8px; border-radius:6px; background:var(--surface2);
  border:1px solid var(--border); font-size:12px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
.chip-k { color:var(--muted); font-size:10.5px; text-transform:uppercase; }
.id-pill { display:inline-block; padding:1px 7px; border-radius:5px; background:rgba(88,166,255,0.14);
  color:var(--accent); text-decoration:none; font-family:ui-monospace,monospace; font-size:12px; }
.diff-box { margin-top:12px; border:1px solid var(--border); border-radius:8px; overflow-x:auto; background:#0b0f14;
  padding:8px 0; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12.5px; }
.diff-line { padding:2px 14px; white-space:pre-wrap; word-break:break-word; }
.diff-add { background:var(--green-bg); color:#7ee787; }
.diff-del { background:var(--red-bg); color:#ffa198; }
.diff-hunk { color:var(--accent); background:rgba(88,166,255,0.08); }
.diff-ctx { color:var(--muted); }
details { margin-top:12px; }
summary { cursor:pointer; color:var(--muted); font-size:12.5px; }
.ref-file { margin-top:8px; color:var(--accent); }
.ref-text { white-space:pre-wrap; background:#0b0f14; border:1px solid var(--border); border-radius:6px; padding:8px; }
.mini-table { margin-top:8px; font-size:12px; }
.controls { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-bottom:12px; }
input[type=search] { background:var(--surface2); border:1px solid var(--border); color:var(--text);
  padding:7px 12px; border-radius:8px; width:320px; font-size:13px; }
.pill-btn { background:var(--surface2); border:1px solid var(--border); color:var(--muted);
  padding:6px 12px; border-radius:8px; cursor:pointer; font-size:12.5px; }
.pill-btn.active { background:rgba(88,166,255,0.16); color:var(--accent); border-color:var(--accent); }
.w-bar { width:64px; height:6px; background:var(--surface2); border-radius:3px; overflow:hidden; display:inline-block;
  vertical-align:middle; margin-right:6px; }
.w-fill { display:block; height:100%; background:linear-gradient(90deg,var(--accent),var(--green)); }
.note { color:var(--muted); font-size:12.5px; margin-top:4px; }
.note.pre { white-space:pre-wrap; }
.routed-note { color:var(--green); font-size:12.5px; margin-top:4px; font-weight:500; }
"##;

// Filters the server-rendered rows in place; it reads only the DOM, so no report data is embedded.
const JS: &str = r##"
(() => {
  let filter = "all", query = "";
  const rows = Array.from(document.querySelectorAll("#ins-body tr"));
  const apply = () => rows.forEach(r => {
    const ok = (filter === "all" || r.dataset.status === filter)
      && (!query || r.textContent.toLowerCase().includes(query));
    r.style.display = ok ? "" : "none";
  });
  const search = document.getElementById("search");
  if (search) search.addEventListener("input", e => { query = e.target.value.toLowerCase(); apply(); });
  document.querySelectorAll(".pill-btn").forEach(btn => btn.addEventListener("click", () => {
    document.querySelectorAll(".pill-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    filter = btn.dataset.filter;
    apply();
  }));
})();
"##;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const EVIL: &str = "<script>alert(1)</script>\"&'";

    #[test]
    fn report_text_is_escaped_everywhere() {
        let report = json!({
            "insights": [
                {"id": EVIL, "kind": EVIL, "what": EVIL, "description": EVIL, "weight": 0.5},
                {"id": "i2", "what": "plain", "weight": 0.2}
            ],
            "repos": [{"repo": EVIL, "ref": EVIL, "commit": EVIL}],
            "leftover_rule": EVIL,
            "scopes": [{
                "scope": EVIL,
                "routed": [{
                    "change": EVIL,
                    "destination": {"kind": "repo", "path": EVIL},
                    "rationale": EVIL,
                    "insight_ids": [EVIL],
                    "edits": [{"replace": {"anchor": EVIL, "with": "x"}}, {"append": {"text": EVIL}}],
                    "references": [{"file": EVIL, "text": EVIL}],
                    "grounding": [{"kind": EVIL, "value": EVIL}],
                    "citations": [{"piece_key": EVIL, "day": EVIL, "content_hash": EVIL}]
                }],
                "skipped": [{"insight_id": "i2", "category": EVIL, "detail": EVIL}],
                "rejected": [{"target": EVIL, "code": EVIL, "reason": EVIL}],
                "abstained": [{"target": {"path": EVIL}, "code": "c", "reason": EVIL}],
                "failure": EVIL,
                "failures": [EVIL]
            }]
        });
        let html = render(&report);
        assert!(!html.contains("<script>alert"));
        assert!(!html.contains("\"&'"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&amp;&#x27;"));
    }

    #[test]
    fn an_insight_a_later_scope_routed_is_not_counted_as_skipped() {
        let skip = |id: &str| json!({"insight_id": id, "category": "no_matching_sink"});
        let scopes = [
            json!({"scope": "repo:x", "skipped": [skip("I001"), skip("I002")]}),
            json!({"scope": "personal", "routed": [{"insight_ids": ["I001"]}], "skipped": [skip("I002")]}),
        ];
        let g = gather(&scopes);
        assert!(!g.skipped_by_insight.contains_key("I001"));
        assert_eq!(g.skip_counts.get("no_matching_sink"), Some(&1));
    }

    #[test]
    fn replace_diff_marks_changed_lines() {
        let old = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
        let new = ["a", "b", "c", "d", "E", "f", "g", "h", "i", "j", "k"];
        let got = unified_diff(&old, &new, 3);
        let expected: Vec<(DiffKind, String)> = [
            (DiffKind::Hunk, "@@ -2,9 +2,10 @@"),
            (DiffKind::Ctx, "b"),
            (DiffKind::Ctx, "c"),
            (DiffKind::Ctx, "d"),
            (DiffKind::Del, "e"),
            (DiffKind::Add, "E"),
            (DiffKind::Ctx, "f"),
            (DiffKind::Ctx, "g"),
            (DiffKind::Ctx, "h"),
            (DiffKind::Ctx, "i"),
            (DiffKind::Ctx, "j"),
            (DiffKind::Add, "k"),
        ]
        .into_iter()
        .map(|(k, l)| (k, l.to_owned()))
        .collect();
        assert_eq!(got, expected);
    }

    #[test]
    fn distant_changes_split_into_hunks() {
        let old: Vec<String> = (0..20).map(|i| i.to_string()).collect();
        let mut new = old.clone();
        new[1] = "x".into();
        new[18] = "y".into();
        let old: Vec<&str> = old.iter().map(String::as_str).collect();
        let new: Vec<&str> = new.iter().map(String::as_str).collect();
        let hunks: Vec<String> = unified_diff(&old, &new, 3)
            .into_iter()
            .filter(|(k, _)| *k == DiffKind::Hunk)
            .map(|(_, l)| l)
            .collect();
        assert_eq!(hunks, ["@@ -1,5 +1,5 @@", "@@ -16,5 +16,5 @@"]);
    }

    #[test]
    fn append_edit_is_all_additions() {
        let lines = edit_lines(&json!({"append": {"text": "one\ntwo"}}));
        let kinds: Vec<DiffKind> = lines.iter().map(|(k, _)| *k).collect();
        assert_eq!(kinds, [DiffKind::Hunk, DiffKind::Add, DiffKind::Add]);
    }

    #[test]
    fn an_edit_of_line_endings_alone_still_shows() {
        let lines = edit_lines(&json!({"replace": {"anchor": "one", "with": "one\n"}}));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].0, DiffKind::Hunk);
        assert!(edit_lines(&json!({"replace": {"anchor": "one", "with": "one"}})).is_empty());
    }

    #[test]
    fn empty_report_renders() {
        assert!(render(&json!({})).starts_with("<!DOCTYPE html>"));
    }

    #[test]
    fn numbers_format_like_the_python_renderer() {
        assert_eq!(fmt_int(1_234_567.9), "1 234 567");
        assert_eq!(fmt_int(-1000.0), "-1 000");
        assert_eq!(fmt_sec(12_345.0), "12.3s");
        assert_eq!(fmt_sec(125_000.0), "2m 05s");
    }
}
