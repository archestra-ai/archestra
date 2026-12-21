//! Renders a nocturne-local `report.json` into one self-contained HTML page.
//!
//! It reads a `serde_json::Value`, not the report structs, so the viewer tolerates partial or
//! older reports and the report types can evolve without touching it: a field a report lacks
//! leaves its part out. Every report string goes through `esc`, and the page has no script.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::{self, Write};

use nocturne_core::evidence::base_session;
use serde_json::Value;

use nocturne_core::decisions::{ReviewKey, review_order};

const STAGES: [&str; 3] = ["miner", "grouper", "curator"];
const DIFF_CONTEXT: usize = 3;
/// Quotes a proposal card shows from its insights.
const QUOTES: usize = 3;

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

/// A proposal's token budget, and what its edits changed and grew by against it.
#[derive(Debug, PartialEq)]
struct TokenBudget {
    /// `None`: files no agent loads have no budget.
    budget: Option<f64>,
    fit: Option<(f64, f64)>,
}

/// `None` for a proposal of a report written before budgets were in tokens, which has none to
/// show: not a budget of zero.
fn token_budget(p: &Value) -> Option<TokenBudget> {
    let budget = p.get("budget_tokens")?.as_f64();
    let fit = p.get("fit").and_then(|f| {
        Some((
            f.get("changed_tokens")?.as_f64()?,
            f.get("net_tokens")?.as_f64()?,
        ))
    });
    Some(TokenBudget { budget, fit })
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

/// A destination or target: the path it names, else its compact JSON.
fn target_path(v: &Value) -> String {
    ["path", "skill_path"]
        .iter()
        .find_map(|k| v.get(k).and_then(Value::as_str))
        .map_or_else(|| display(v), str::to_owned)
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

#[derive(Default)]
struct Gathered<'a> {
    routed: Vec<&'a Value>,
    rejected: Vec<&'a Value>,
    abstained: Vec<&'a Value>,
    routed_insights: HashSet<&'a str>,
    skipped_by_insight: HashMap<&'a str, Skip<'a>>,
    skip_counts: BTreeMap<&'a str, usize>,
    failures: Vec<String>,
}

fn gather(scopes: &[Value]) -> Gathered<'_> {
    let mut g = Gathered::default();
    for sc in scopes {
        for p in list(sc, "routed") {
            g.routed.push(p);
            g.routed_insights
                .extend(list(p, "insight_ids").iter().filter_map(Value::as_str));
        }
        // A later scope that took an insight up again has the last word on it.
        for s in list(sc, "skipped") {
            g.skipped_by_insight.insert(
                text(s, "insight_id"),
                Skip {
                    category: text(s, "category"),
                    detail: text(s, "detail"),
                },
            );
        }
        g.rejected.extend(list(sc, "rejected"));
        g.abstained.extend(list(sc, "abstained"));
        let failure = sc.get("failure").filter(|f| !f.is_null());
        for f in failure.into_iter().chain(list(sc, "failures")) {
            g.failures
                .push(format!("{}: {}", text(sc, "scope"), display(f)));
        }
    }
    g.skipped_by_insight
        .retain(|iid, _| !g.routed_insights.contains(iid));
    for skip in g.skipped_by_insight.values() {
        *g.skip_counts.entry(skip.category).or_default() += 1;
    }
    // Gathered in routing order, which breaks the review order's last tie.
    let mut keyed: Vec<(ReviewKey<usize>, &Value)> = g
        .routed
        .iter()
        .enumerate()
        .map(|(id, p)| (review_key(p, id), *p))
        .collect();
    keyed.sort_by(|a, b| review_order(&a.0, &b.0));
    g.routed = keyed.into_iter().map(|(_, p)| p).collect();
    g
}

/// What the review order reads of a routed proposal; a report from before review scores, or
/// with none, has only weights.
fn review_key(p: &Value, id: usize) -> ReviewKey<usize> {
    ReviewKey {
        review_score: review_score(p),
        weight: p.get("weight").and_then(Value::as_f64),
        support_pieces: p
            .get("support")
            .and_then(|s| s.get("supporting"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        id,
    }
}

fn review_score(p: &Value) -> Option<f64> {
    p.get("decision_score")?.get("review_score")?.as_f64()
}

type Insights<'a> = HashMap<&'a str, &'a Value>;

// ---------------------------------------------------------------------------------------------
// Sections, in page order: summary, routed, drafts, skipped, cost, run details

fn write_report(out: &mut String, report: &Value) -> fmt::Result {
    let g = gather(list(report, "scopes"));
    let insights: Insights = list(report, "insights")
        .iter()
        .map(|i| (text(i, "id"), i))
        .collect();
    write!(
        out,
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\" />\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n\
         <title>Nocturne report</title>\n<style>{CSS}</style>\n</head>\n<body>\n<main>\n"
    )?;
    write_summary(out, report, &g)?;
    write_routed(out, &g, &insights)?;
    write_drafts(out, &g)?;
    write_skipped(out, &g, &insights)?;
    write_cost(out, report)?;
    write_run_details(out, report)?;
    writeln!(out, "</main>\n</body>\n</html>")
}

/// `run-2026-12-17T155614Z-3LQa` -> `2026-12-17 15:56:14 UTC`.
fn run_time(folder: &str) -> Option<String> {
    let (day, time) = folder
        .strip_prefix("run-")?
        .split_once('Z')?
        .0
        .split_once('T')?;
    match (time.len(), time.bytes().all(|b| b.is_ascii_digit())) {
        (6, true) => Some(format!(
            "{day} {}:{}:{} UTC",
            &time[..2],
            &time[2..4],
            &time[4..]
        )),
        _ => None,
    }
}

fn write_summary(out: &mut String, report: &Value, g: &Gathered) -> fmt::Result {
    let mut facts = Vec::new();
    if let Some(when) = run_time(text(report, "run_folder")) {
        facts.push(esc(&when));
    }
    let models = report.get("models").unwrap_or(&Value::Null);
    for stage in STAGES {
        if let Some(model) = models.get(stage).and_then(Value::as_str) {
            facts.push(format!("{stage} <code>{}</code>", esc(model)));
        }
    }
    for r in list(report, "repos") {
        let commit: String = text(r, "commit").chars().take(12).collect();
        facts.push(format!(
            "{} @ {} <code>{}</code>",
            esc(&display(r.get("repo").unwrap_or(&Value::Null))),
            esc(text(r, "ref")),
            esc(&commit)
        ));
    }
    facts.push(format!(
        "<b>${:.2}</b> total",
        num(report, "total_cost_usd")
    ));

    let counts = report.get("counts").unwrap_or(&Value::Null);
    let c = |k: &str| fmt_int(num(counts, k));
    let pieces = match counts.get("sessions") {
        Some(_) => format!("{} pieces ({} sessions)", c("pieces"), c("sessions")),
        None => format!("{} pieces", c("pieces")),
    };
    let to_repo = g
        .routed
        .iter()
        .filter(|p| {
            p.get("destination")
                .is_some_and(|d| text(d, "kind") == "repo")
        })
        .count();
    let funnel = [
        format!("{} session files", c("session_files")),
        pieces,
        format!("{} records", c("records")),
        format!("{} entries", c("entries")),
        format!(
            "{} insights ({} problem / {} chore)",
            c("insights"),
            c("insights_problem"),
            c("insights_chore")
        ),
        format!(
            "{} proposals routed (repo {to_repo}, personal {})",
            g.routed.len(),
            g.routed.len() - to_repo
        ),
    ];
    write!(
        out,
        "<header id=\"summary\"><h1>Nocturne report</h1><p class=\"meta\">{}</p>\
         <p class=\"funnel\">{}</p>",
        facts.join(" · "),
        funnel.join(" <span class=\"arrow\">→</span> ")
    )?;
    if !g.failures.is_empty() {
        out.push_str("<div class=\"alert\"><b>Scope failures</b>");
        for f in &g.failures {
            write!(out, "<div class=\"mono\">{}</div>", esc(f))?;
        }
        out.push_str("</div>");
    }
    out.push_str("</header>\n");
    Ok(())
}

fn tag(out: &mut String, class: &str, label: &str) -> fmt::Result {
    match label {
        "" => Ok(()),
        label => write!(out, "<span class=\"tag {class}\">{}</span>", esc(label)),
    }
}

fn write_diff(out: &mut String, edits: &[Value]) -> fmt::Result {
    if edits.is_empty() {
        return Ok(());
    }
    out.push_str("<div class=\"diff\">");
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

fn write_routed(out: &mut String, g: &Gathered, insights: &Insights) -> fmt::Result {
    write!(
        out,
        "<section id=\"routed\"><h2>Routed proposals <span class=\"count\">{}</span></h2>",
        g.routed.len()
    )?;
    if g.routed.is_empty() {
        out.push_str("<p class=\"muted\">No proposal was routed.</p>");
    }
    for (n, p) in g.routed.iter().enumerate().map(|(i, p)| (i + 1, *p)) {
        let dest = p.get("destination").unwrap_or(&Value::Null);
        let ids: Vec<&str> = list(p, "insight_ids")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let cited: Vec<&Value> = ids
            .iter()
            .filter_map(|i| insights.get(i).copied())
            .collect();
        let kinds: BTreeSet<&str> = cited.iter().map(|i| text(i, "kind")).collect();

        write!(
            out,
            "<article class=\"card\" id=\"proposal-{n}\"><div class=\"card-head\">\
             <span class=\"ordinal\">#{n}</span><code class=\"path\">{}</code></div><div class=\"tags\">",
            esc(&target_path(dest))
        )?;
        tag(out, "tag-scope", text(dest, "kind"))?;
        tag(out, "", &display(p.get("change").unwrap_or(&Value::Null)))?;
        for kind in kinds {
            tag(out, "tag-kind", kind)?;
        }
        if let Some(repo) = dest.get("repo").and_then(Value::as_str) {
            write!(out, "<span class=\"muted mono\">{}</span>", esc(repo))?;
        }
        out.push_str("</div>");

        for id in &ids {
            let what = insights.get(id).map_or("", |i| text(i, "what"));
            write!(
                out,
                "<p class=\"why\"><span class=\"mono muted\">{}</span> {}</p>",
                esc(id),
                esc(what)
            )?;
        }
        let rationale = text(p, "rationale");
        if !rationale.is_empty() {
            write!(out, "<p class=\"rationale\">{}</p>", esc(rationale))?;
        }

        match p.get("handoff").filter(|h| !h.is_null()) {
            Some(h) => write!(
                out,
                "<div class=\"handoff\"><p><strong>Handoff to {}: {}</strong></p>\
                 <p>{}</p><p>Recommended action: {}</p><p>Done when: {}</p></div>",
                esc(&display(h.get("owner").unwrap_or(&Value::Null))),
                esc(text(h, "title")),
                esc(text(h, "problem")),
                esc(text(h, "recommended_action")),
                esc(text(h, "done_condition")),
            )?,
            None => {
                write_diff(out, list(p, "edits"))?;
                for f in list(p, "additional_files") {
                    let path = f.get("destination").map_or_else(String::new, target_path);
                    write!(out, "<p><code class=\"path\">{}</code></p>", esc(&path))?;
                    write_diff(out, list(f, "edits"))?;
                }
            }
        }

        let cites = list(p, "citations");
        let piece_keys: Vec<&str> = cites.iter().map(|c| text(c, "piece_key")).collect();
        let sessions: BTreeSet<&str> = piece_keys.iter().map(|k| base_session(k)).collect();
        let days: BTreeSet<&str> = cites.iter().map(|c| text(c, "day")).collect();
        let support = p.get("support").unwrap_or(&Value::Null);
        let score = review_score(p).map_or(String::new(), |s| format!(" · review score {s:.3}"));
        let budget = token_budget(p).map_or(String::new(), |b| {
            let changed = b.fit.map_or(String::new(), |(changed, net)| {
                format!(
                    ", {} tokens changed, net {}",
                    fmt_int(changed),
                    fmt_int(net)
                )
            });
            match b.budget {
                Some(budget) => format!(" · budget {} tokens{changed}", fmt_int(budget)),
                None => format!(" · no token budget{changed}"),
            }
        });
        write!(
            out,
            "<p class=\"evidence\">{} sessions · {} pieces · {} days · weight {:.3}{score}{budget} · \
             support {}/{}</p>",
            sessions.len(),
            cites.len(),
            days.len(),
            num(p, "weight"),
            fmt_int(num(support, "supporting")),
            fmt_int(num(support, "eligible")),
        )?;

        for q in cited.iter().flat_map(|i| list(i, "quotes")).take(QUOTES) {
            write!(out, "<blockquote>{}</blockquote>", esc(text(q, "text")))?;
        }

        let described: Vec<&&Value> = cited
            .iter()
            .filter(|i| !text(i, "description").is_empty())
            .collect();
        if !described.is_empty() {
            out.push_str("<details><summary>Insight description</summary>");
            for i in described {
                write!(out, "<p class=\"pre\">{}</p>", esc(text(i, "description")))?;
            }
            out.push_str("</details>");
        }
        write!(
            out,
            "<details><summary>Pieces ({})</summary><ul class=\"pieces mono\">",
            cites.len()
        )?;
        for c in cites {
            write!(
                out,
                "<li>{} <span class=\"muted\">{}</span></li>",
                esc(text(c, "piece_key")),
                esc(text(c, "day"))
            )?;
        }
        out.push_str("</ul></details></article>");
    }
    out.push_str("</section>\n");
    Ok(())
}

fn write_drafts(out: &mut String, g: &Gathered) -> fmt::Result {
    if g.rejected.is_empty() && g.abstained.is_empty() {
        return Ok(());
    }
    write!(
        out,
        "<details id=\"drafts\" class=\"section\"><summary><h2>Rejected and abstained drafts \
         <span class=\"count\">{} rejected · {} abstained</span></h2></summary>",
        g.rejected.len(),
        g.abstained.len()
    )?;
    for (outcome, items) in [("rejected", &g.rejected), ("abstained", &g.abstained)] {
        for it in items.iter() {
            out.push_str("<details class=\"draft\"><summary>");
            tag(out, &format!("tag-{outcome}"), outcome)?;
            write!(
                out,
                " <code>{}</code> <code class=\"path\">{}</code></summary><p>{}</p>",
                esc(text(it, "code")),
                esc(&target_path(it.get("target").unwrap_or(&Value::Null))),
                esc(text(it, "reason"))
            )?;
            let ids: Vec<String> = list(it, "insight_ids")
                .iter()
                .map(|i| esc(&display(i)))
                .collect();
            if !ids.is_empty() {
                write!(out, "<p class=\"muted mono\">{}</p>", ids.join(", "))?;
            }
            write_diff(out, list(it, "edits"))?;
            out.push_str("</details>");
        }
    }
    out.push_str("</details>\n");
    Ok(())
}

fn write_skipped(out: &mut String, g: &Gathered, insights: &Insights) -> fmt::Result {
    let mut groups: BTreeMap<&str, Vec<(&str, &str)>> = BTreeMap::new();
    for (iid, skip) in &g.skipped_by_insight {
        groups
            .entry(skip.category)
            .or_default()
            .push((iid, skip.detail));
    }
    // Neither routed nor skipped, such as an insight of a failed scope.
    let mut undecided: Vec<(&str, &str)> = insights
        .keys()
        .filter(|i| !g.routed_insights.contains(*i) && !g.skipped_by_insight.contains_key(*i))
        .map(|i| (*i, ""))
        .collect();
    let total: usize = groups.values().map(Vec::len).sum::<usize>() + undecided.len();
    if total == 0 {
        return Ok(());
    }
    let mut groups: Vec<(&str, Vec<(&str, &str)>)> = groups.into_iter().collect();
    if !undecided.is_empty() {
        undecided.sort_unstable();
        groups.push(("no decision", undecided));
    }
    groups.sort_by_key(|(_, items)| std::cmp::Reverse(items.len()));
    let weight = |iid: &str| insights.get(iid).map_or(0.0, |i| num(i, "weight"));

    write!(
        out,
        "<section id=\"skipped\"><h2>Skipped insights <span class=\"count\">{total}</span></h2>"
    )?;
    for (category, mut items) in groups {
        items.sort_by(|a, b| weight(b.0).total_cmp(&weight(a.0)));
        write!(
            out,
            "<details class=\"skip-group\"><summary>{} <span class=\"count\">{}</span></summary>",
            esc(&category.replace('_', " ")),
            items.len()
        )?;
        for (iid, detail) in items {
            let ins = insights.get(iid).copied().unwrap_or(&Value::Null);
            write!(
                out,
                "<div class=\"skip\"><div><span class=\"mono\">{}</span> ",
                esc(iid)
            )?;
            tag(out, "tag-kind", text(ins, "kind"))?;
            write!(
                out,
                " <span class=\"muted\">{} sessions · {} pieces · {} days · weight {:.3}</span></div>\
                 <p>{}</p>",
                fmt_int(num(ins, "sessions")),
                fmt_int(num(ins, "pieces")),
                fmt_int(num(ins, "days")),
                num(ins, "weight"),
                esc(text(ins, "what"))
            )?;
            if !detail.is_empty() {
                write!(out, "<p class=\"detail\">{}</p>", esc(detail))?;
            }
            out.push_str("</div>");
        }
        out.push_str("</details>");
    }
    out.push_str("</section>\n");
    Ok(())
}

fn write_cost(out: &mut String, report: &Value) -> fmt::Result {
    let stages = report.get("stages").unwrap_or(&Value::Null);
    out.push_str(
        "<section id=\"cost\"><h2>Cost by stage</h2><table><thead><tr><th>Stage</th>\
         <th class=\"n\">Calls</th><th class=\"n\">Input tokens</th><th class=\"n\">Cached</th>\
         <th class=\"n\">Output tokens</th><th class=\"n\">Call time</th><th class=\"n\">Cost</th>\
         </tr></thead><tbody>",
    );
    let mut total = [0.0f64; 6];
    for stage in STAGES {
        let st = stages.get(stage).unwrap_or(&Value::Null);
        let row = [
            num(st, "calls"),
            num(st, "input_tokens"),
            num(st, "cached_input_tokens"),
            num(st, "output_tokens"),
            num(st, "latency_ms"),
            num(st, "cost_usd"),
        ];
        for (t, v) in total.iter_mut().zip(row) {
            *t += v;
        }
        let mut notes = String::new();
        for (key, what) in [
            ("failed_calls", "failed"),
            ("calls_without_cost", "unpriced"),
        ] {
            let n = num(st, key);
            if n > 0.0 {
                write!(
                    notes,
                    " <span class=\"warn\">({} {what})</span>",
                    fmt_int(n)
                )?;
            }
        }
        write_cost_row(out, stage, &row, &notes)?;
    }
    // The decision calls are no stage of the meter's, but the total counts their cost.
    if let Some(d) = report.get("decisions") {
        let row = [
            num(d, "calls"),
            num(d, "input_tokens"),
            0.0,
            num(d, "output_tokens"),
            0.0,
            num(d, "cost_usd"),
        ];
        for (t, v) in total.iter_mut().zip(row) {
            *t += v;
        }
        write_cost_row(out, "decisions", &row, "")?;
    }
    write_cost_row(out, "total", &total, "")?;
    out.push_str(
        "</tbody></table><p class=\"muted\">Call time sums each call's latency; calls overlap.</p>\
         </section>\n",
    );
    Ok(())
}

fn write_cost_row(out: &mut String, stage: &str, r: &[f64; 6], notes: &str) -> fmt::Result {
    write!(
        out,
        "<tr><td>{stage}{notes}</td><td class=\"n\">{}</td><td class=\"n\">{}</td>\
         <td class=\"n\">{:.0}%</td><td class=\"n\">{}</td><td class=\"n\">{}</td>\
         <td class=\"n\">${:.2}</td></tr>",
        fmt_int(r[0]),
        fmt_int(r[1]),
        pct(r[2], r[1]),
        fmt_int(r[3]),
        fmt_sec(r[4]),
        r[5],
    )
}

fn write_run_details(out: &mut String, report: &Value) -> fmt::Result {
    out.push_str(
        "<details id=\"run-details\" class=\"section\"><summary><h2>Run details</h2></summary>",
    );
    if let Some(counts) = report.get("counts").and_then(Value::as_object) {
        out.push_str("<dl class=\"counts\">");
        for (k, v) in counts {
            write!(
                out,
                "<div><dt>{}</dt><dd>{}</dd></div>",
                esc(&k.replace('_', " ")),
                fmt_int(v.as_f64().unwrap_or(0.0))
            )?;
        }
        out.push_str("</dl>");
    }
    let scopes = list(report, "scopes");
    if !scopes.is_empty() {
        out.push_str(
            "<table><thead><tr><th>Scope</th><th class=\"n\">Insights</th><th class=\"n\">Routed</th>\
             <th class=\"n\">Skipped</th><th class=\"n\">Rejected</th><th class=\"n\">Abstained</th>\
             <th class=\"n\">Carried</th></tr></thead><tbody>",
        );
        for sc in scopes {
            write!(
                out,
                "<tr><td class=\"mono\">{}</td>",
                esc(text(sc, "scope"))
            )?;
            for key in [
                "insights",
                "routed",
                "skipped",
                "rejected",
                "abstained",
                "carried",
            ] {
                write!(out, "<td class=\"n\">{}</td>", list(sc, key).len())?;
            }
            out.push_str("</tr>");
        }
        out.push_str("</tbody></table>");
    }
    let rule = text(report, "leftover_rule");
    if !rule.is_empty() {
        write!(out, "<p class=\"muted\">{}</p>", esc(rule))?;
    }
    for r in list(report, "repos") {
        write!(
            out,
            "<p class=\"mono muted\">{} {} {}</p>",
            esc(&display(r.get("repo").unwrap_or(&Value::Null))),
            esc(text(r, "ref")),
            esc(text(r, "commit"))
        )?;
    }
    out.push_str("</details>\n");
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Static assets

const CSS: &str = r##"
:root { --text:#1f2328; --muted:#59636e; --border:#d1d9e0; --surface:#f6f8fa; --accent:#0969da;
  --add-bg:#dafbe1; --add:#1a7f37; --del-bg:#ffebe9; --del:#cf222e; --hunk-bg:#ddf4ff; --warn:#9a6700; }
* { box-sizing:border-box; }
body { margin:0; background:#fff; color:var(--text); font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",
  Roboto,"Helvetica Neue",Arial,sans-serif; }
main { max-width:1040px; margin:0 auto; padding:32px 24px 80px; }
h1 { font-size:26px; margin:0 0 6px; }
h2 { font-size:19px; margin:40px 0 14px; display:inline-block; }
code, .mono, .diff, pre { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:13px; }
code { background:var(--surface); padding:1px 5px; border-radius:4px; }
.muted { color:var(--muted); }
.count { color:var(--muted); font-weight:400; font-size:15px; margin-left:6px; }
.meta { color:var(--muted); margin:0 0 10px; }
.funnel { font-size:16px; margin:0; padding:12px 16px; background:var(--surface); border-radius:8px; }
.arrow { color:var(--muted); margin:0 4px; }
.alert { margin-top:12px; padding:10px 14px; border:1px solid var(--del); background:var(--del-bg); border-radius:8px; }
.card { border:1px solid var(--border); border-radius:10px; padding:18px 20px; margin:0 0 20px; }
.card-head { display:flex; gap:10px; align-items:baseline; flex-wrap:wrap; }
.ordinal { color:var(--muted); font-weight:600; }
.path { font-size:14px; font-weight:600; background:none; padding:0; word-break:break-all; }
.tags { display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin:8px 0 10px; }
.tag { display:inline-block; padding:1px 8px; border-radius:999px; font-size:12px; font-weight:600;
  border:1px solid var(--border); background:var(--surface); }
.tag-scope { color:var(--accent); border-color:#b6d7ff; background:#eef6ff; }
.tag-kind { color:#6639ba; border-color:#d8c8f5; background:#f6f0ff; }
.tag-rejected { color:var(--del); border-color:#ffcecb; background:var(--del-bg); }
.tag-abstained { color:var(--warn); border-color:#f0d78a; background:#fff8c5; }
.why { margin:4px 0; font-weight:600; }
.rationale { margin:6px 0 0; color:var(--muted); }
.diff { margin:14px 0; border:1px solid var(--border); border-radius:8px; overflow-x:auto; padding:6px 0; }
.diff-line { padding:1px 14px; white-space:pre-wrap; word-break:break-word; }
.diff-add { background:var(--add-bg); }
.diff-del { background:var(--del-bg); }
.diff-hunk { background:var(--hunk-bg); color:var(--muted); }
.evidence { margin:10px 0; color:var(--muted); font-variant-numeric:tabular-nums; }
blockquote { margin:8px 0; padding:4px 14px; border-left:3px solid var(--border); white-space:pre-wrap; }
details { margin:8px 0; }
summary { cursor:pointer; color:var(--muted); }
details.section > summary, .skip-group > summary { color:var(--text); }
details.section > summary h2 { margin:40px 0 6px; }
.pieces { margin:6px 0; padding-left:20px; }
.pre { white-space:pre-wrap; }
.draft { border:1px solid var(--border); border-radius:8px; padding:10px 14px; }
.draft > summary { color:var(--text); }
.skip-group { border-top:1px solid var(--border); padding-top:8px; }
.skip-group > summary { font-weight:600; }
.skip { padding:10px 0 10px 16px; border-bottom:1px solid var(--surface); }
.skip p { margin:4px 0; }
.detail { color:var(--muted); }
table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
th, td { text-align:left; padding:7px 10px; border-bottom:1px solid var(--border); }
th { font-size:13px; color:var(--muted); font-weight:600; }
.n { text-align:right; white-space:nowrap; }
tbody tr:last-child td { font-weight:600; }
#run-details tbody tr:last-child td { font-weight:400; }
.warn { color:var(--warn); font-weight:600; }
.counts { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:2px 24px; margin:8px 0 16px; }
.counts div { display:flex; justify-content:space-between; border-bottom:1px solid var(--surface); padding:3px 0; }
.counts dd { margin:0; font-variant-numeric:tabular-nums; }
"##;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const EVIL: &str = "<script>alert(1)</script>\"&'";

    #[test]
    fn a_report_from_before_token_budgets_shows_none() {
        let older = json!({"budget": 12, "fit": {"changed_lines": 3, "net_lines": 2}});
        assert_eq!(token_budget(&older), None);
        let unfit = json!({"budget_tokens": 120, "fit": {"changed_lines": 3, "net_lines": 2}});
        assert_eq!(
            token_budget(&unfit),
            Some(TokenBudget {
                budget: Some(120.0),
                fit: None
            })
        );
        let current = json!({"budget_tokens": 120, "fit": {"changed_tokens": 9, "net_tokens": -2}});
        assert_eq!(
            token_budget(&current),
            Some(TokenBudget {
                budget: Some(120.0),
                fit: Some((9.0, -2.0))
            })
        );
        let free = json!({"budget_tokens": null, "fit": {"changed_tokens": 9, "net_tokens": 9}});
        assert_eq!(
            token_budget(&free),
            Some(TokenBudget {
                budget: None,
                fit: Some((9.0, 9.0))
            })
        );
    }

    #[test]
    fn report_text_is_escaped_everywhere() {
        let report = json!({
            "run_folder": EVIL,
            "models": {"miner": EVIL, "grouper": EVIL, "curator": EVIL},
            "insights": [
                {"id": EVIL, "kind": EVIL, "what": EVIL, "description": EVIL, "weight": 0.5,
                 "quotes": [{"entry": EVIL, "piece": EVIL, "text": EVIL}]},
                {"id": "i2", "kind": EVIL, "what": EVIL, "weight": 0.2}
            ],
            "repos": [{"repo": EVIL, "ref": EVIL, "commit": EVIL}],
            "leftover_rule": EVIL,
            "counts": {EVIL: 1},
            "scopes": [{
                "scope": EVIL,
                "routed": [{
                    "change": EVIL,
                    "destination": {"kind": EVIL, "path": EVIL, "repo": EVIL},
                    "rationale": EVIL,
                    "insight_ids": [EVIL],
                    "edits": [{"replace": {"anchor": EVIL, "with": "x"}}, {"append": {"text": EVIL}}],
                    "citations": [{"piece_key": EVIL, "day": EVIL}]
                }],
                "skipped": [{"insight_id": "i2", "category": EVIL, "detail": EVIL}],
                "rejected": [{"target": {"kind": EVIL, "skill_path": EVIL}, "code": EVIL, "reason": EVIL,
                              "insight_ids": [EVIL], "edits": [{"append": {"text": EVIL}}]}],
                "abstained": [{"target": {"path": EVIL}, "code": EVIL, "reason": EVIL}],
                "failure": EVIL,
                "failures": [EVIL]
            }]
        });
        let html = render(&report);
        assert!(!html.contains("<script>alert"));
        assert!(!html.contains("\"&'"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&amp;&#x27;"));
    }

    fn one_of_each() -> Value {
        json!({
            "counts": {"pieces": 3},
            "insights": [
                {"id": "I001", "kind": "problem", "what": "w", "weight": 0.5},
                {"id": "I002", "kind": "chore", "what": "w", "weight": 0.2}
            ],
            "stages": {"miner": {"calls": 1}},
            "scopes": [{
                "scope": "personal",
                "routed": [{
                    "destination": {"kind": "personal", "path": "~/.claude/CLAUDE.md"},
                    "insight_ids": ["I001"],
                    "edits": [{"replace": {"anchor": "keep\nold line\n", "with": "keep\nnew line\n"}}]
                }],
                "skipped": [{"insight_id": "I002", "category": "not_actionable"}],
                "rejected": [{"target": {"path": "x"}, "code": "c", "reason": "r",
                              "edits": [{"append": {"text": "drafted line"}}]}]
            }]
        })
    }

    fn position(html: &str, needle: &str) -> usize {
        html.find(needle)
            .unwrap_or_else(|| panic!("{needle} is missing"))
    }

    #[test]
    fn sections_come_in_reading_order() {
        let html = render(&one_of_each());
        let order = [
            "id=\"summary\"",
            "id=\"routed\"",
            "id=\"drafts\"",
            "id=\"skipped\"",
            "id=\"cost\"",
            "id=\"run-details\"",
        ]
        .map(|id| position(&html, id));
        assert!(order.is_sorted(), "{order:?}");
    }

    #[test]
    fn a_routed_proposal_shows_its_diff() {
        let html = render(&one_of_each());
        let card = position(&html, "id=\"proposal-1\"");
        let removed = position(&html, "<div class=\"diff-line diff-del\">-old line</div>");
        let added = position(&html, "<div class=\"diff-line diff-add\">+new line</div>");
        assert!(card < removed && removed < added);
        assert!(added < position(&html, "id=\"drafts\""));
    }

    #[test]
    fn drafts_skips_and_run_details_start_collapsed() {
        let html = render(&one_of_each());
        for opening in [
            "<details id=\"drafts\" class=\"section\">",
            "<details class=\"draft\">",
            "<details class=\"skip-group\">",
            "<details id=\"run-details\" class=\"section\">",
        ] {
            position(&html, opening);
        }
        assert!(!html.contains("<details open"));
        position(
            &html,
            "<div class=\"diff-line diff-add\">+drafted line</div>",
        );
    }

    #[test]
    fn routed_proposals_are_listed_in_the_review_order() {
        let routed = |id: &str, weight: f64, score: Option<f64>| {
            let mut p =
                json!({"insight_ids": [id], "weight": weight, "support": {"supporting": 1}});
            if let Some(score) = score {
                p["decision_score"] = json!({"review_score": score});
            }
            p
        };
        let scopes = [json!({"scope": "personal", "routed": [
            routed("zero", 5.0, Some(0.0)),
            routed("unscored", 0.5, None),
            routed("high", 0.1, Some(2.0)),
            json!({"insight_ids": ["broken"]}),
        ]})];
        let g = gather(&scopes);
        let order: Vec<&str> = g
            .routed
            .iter()
            .filter_map(|p| p["insight_ids"][0].as_str())
            .collect();
        assert_eq!(order, ["high", "unscored", "zero", "broken"]);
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
    fn the_run_folder_names_its_start() {
        assert_eq!(
            run_time("run-2026-12-17T155614Z-3LQa").as_deref(),
            Some("2026-12-17 15:56:14 UTC")
        );
        assert_eq!(run_time("elsewhere"), None);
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
