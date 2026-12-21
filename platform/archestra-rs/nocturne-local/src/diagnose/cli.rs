//! `nocturne-local diagnose ...`: the pilots' flags, and the exit code each outcome gets.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::Subcommand;
use nocturne_core::corpus::Day;

use super::git::Checkout;
use super::loose_ends::{self, History, OwnerId, Scope, TenantId};
use super::{DiagnoseError, Output, Paths, drift, quotes, read_json, resolved, shadow};
use crate::artifacts::write_atomic;

fn day(raw: &str) -> Result<Day, String> {
    Day::try_from(raw).map_err(|e| e.to_string())
}

#[derive(Subcommand)]
pub enum Diagnose {
    /// Check landed guidance against a pinned commit: does it survive, and do its premises hold
    Drift {
        /// The checkout to read; only its object database at --commit is read
        #[arg(long)]
        repo: PathBuf,
        /// The commit to pin
        #[arg(long, default_value = "HEAD")]
        commit: String,
        /// The repository the checkout is, as the manifest's entries name it
        #[arg(long, value_name = "ID")]
        repo_id: String,
        /// The reviewed manifest of landed guidance (JSON)
        #[arg(long)]
        manifest: PathBuf,
        /// A folder for drift.json and drift.md [default: the JSON on stdout]
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// One owner's deferred work and dead ends, from their authorized pieces only
    LooseEnds {
        /// A snapshot manifest of reviewed pieces (JSON)
        #[arg(long)]
        pieces: PathBuf,
        #[arg(long)]
        tenant: String,
        #[arg(long)]
        owner: String,
        /// Read only pieces and commits up to the end of this UTC day
        #[arg(long, value_name = "YYYY-MM-DD", value_parser = day)]
        cutoff: Option<Day>,
        /// Check outcomes at the end of this day, apart from every predictor
        #[arg(long, value_name = "YYYY-MM-DD", value_parser = day, requires_all = ["cutoff", "repo"])]
        eval_window_end: Option<Day>,
        /// A checkout to follow anchored items' files in
        #[arg(long)]
        repo: Option<PathBuf>,
        /// The revision whose history is followed
        #[arg(long, default_value = "HEAD", requires = "repo")]
        repo_ref: String,
        /// Show a short snippet of each item's words [default: redacted]
        #[arg(long)]
        include_quotes: bool,
        /// A folder for loose-ends.json and loose-ends.md [default: the JSON on stdout]
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// Check mined problems' quotes against authorized piece snapshots
    Quotes {
        /// The Miner's records: `{records: [{piece_key, revision, problems}]}`
        #[arg(long)]
        records: PathBuf,
        /// Immutable piece snapshots: `{snapshots: [{piece_key, revision, authorization, prompts}]}`
        #[arg(long)]
        snapshots: PathBuf,
        /// Sampled cases per class, for a person to audit
        #[arg(long, default_value_t = 5)]
        samples: usize,
        /// A folder for quotes.json and quotes.md [default: the JSON on stdout]
        #[arg(long)]
        out: Option<PathBuf>,
        /// Also write a failure-class labeling sheet of a run's insights here (JSON)
        #[arg(long, value_name = "PATH", requires = "run_report")]
        export_shadow_sheet: Option<PathBuf>,
        /// The run's report.json the sheet is made from
        #[arg(long, value_name = "PATH", requires = "export_shadow_sheet")]
        run_report: Option<PathBuf>,
        /// Leave the strata and the model's reasons out of the sheet
        #[arg(long, requires = "export_shadow_sheet")]
        blind: bool,
    },
}

pub fn run(command: Diagnose) -> ExitCode {
    let result = match command {
        Diagnose::Drift {
            repo,
            commit,
            repo_id,
            manifest,
            out,
        } => run_drift(&repo, &commit, &repo_id, &manifest, out),
        Diagnose::LooseEnds {
            pieces,
            tenant,
            owner,
            cutoff,
            eval_window_end,
            repo,
            repo_ref,
            include_quotes,
            out,
        } => run_loose_ends(LooseEndsArgs {
            pieces,
            scope: Scope {
                tenant: TenantId(tenant),
                owner: OwnerId(owner),
                cutoff,
            },
            eval_window_end,
            repo,
            repo_ref,
            include_quotes,
            out,
        }),
        Diagnose::Quotes {
            records,
            snapshots,
            samples,
            out,
            export_shadow_sheet,
            run_report,
            blind,
        } => run_quotes(QuotesArgs {
            records,
            snapshots,
            samples,
            out,
            shadow: export_shadow_sheet.zip(run_report),
            blind,
        }),
    };
    match result {
        Ok(written) => {
            for path in written {
                println!("{}", path.display());
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{e}");
            match e {
                DiagnoseError::Usage(_) | DiagnoseError::Parse { .. } => ExitCode::from(2),
                DiagnoseError::Read { .. }
                | DiagnoseError::Write { .. }
                | DiagnoseError::Git { .. } => ExitCode::FAILURE,
            }
        }
    }
}

fn run_drift(
    repo: &Path,
    commit: &str,
    repo_id: &str,
    manifest: &Path,
    out: Option<PathBuf>,
) -> Result<Vec<PathBuf>, DiagnoseError> {
    let checkout = Checkout::open(repo)?;
    let output = Output::new(
        out,
        "drift",
        &Paths {
            checkouts: &[checkout.root()],
            inputs: &[manifest],
            outputs: &[],
        },
    )?;
    let manifest: drift::Manifest = read_json(manifest)?;
    let commit = checkout
        .commit(commit)
        .ok_or_else(|| DiagnoseError::Usage(format!("--commit {commit} names no commit")))?;
    let report = drift::Audit {
        checkout: &checkout,
        commit: &commit,
        repo: repo_id,
    }
    .run(&manifest)?;
    output.emit("drift", &report, &drift::markdown(&report))
}

struct LooseEndsArgs {
    pieces: PathBuf,
    scope: Scope,
    eval_window_end: Option<Day>,
    repo: Option<PathBuf>,
    repo_ref: String,
    include_quotes: bool,
    out: Option<PathBuf>,
}

fn run_loose_ends(args: LooseEndsArgs) -> Result<Vec<PathBuf>, DiagnoseError> {
    if let (Some(cutoff), Some(end)) = (args.scope.cutoff, args.eval_window_end)
        && end < cutoff
    {
        return Err(DiagnoseError::Usage(
            "--eval-window-end is before --cutoff".into(),
        ));
    }
    let checkout = args.repo.as_deref().map(Checkout::open).transpose()?;
    let checkouts: Vec<&Path> = checkout.iter().map(Checkout::root).collect();
    let output = Output::new(
        args.out,
        "loose-ends",
        &Paths {
            checkouts: &checkouts,
            inputs: &[&args.pieces],
            outputs: &[],
        },
    )?;
    let input: loose_ends::Pieces = read_json(&args.pieces)?;
    let gated =
        loose_ends::gate(input, args.scope).map_err(|e| DiagnoseError::Usage(e.to_string()))?;
    // One checkout is one repository's history: it says nothing about another partition's.
    if checkout.is_some() && gated.repos() > 1 {
        return Err(DiagnoseError::Usage(
            "--repo follows one repository, but the authorized pieces span several; filter the input to one repository".into(),
        ));
    }
    let history = checkout
        .as_ref()
        .map(|c| History::new(c, &args.repo_ref, gated.cutoff(), args.eval_window_end))
        .transpose()?;
    let report = loose_ends::diagnose(
        &gated,
        &loose_ends::Options {
            include_quotes: args.include_quotes,
            history: history.as_ref(),
            eval_window_end: args.eval_window_end,
        },
    );
    output.emit("loose-ends", &report, &loose_ends::markdown(&report))
}

struct QuotesArgs {
    records: PathBuf,
    snapshots: PathBuf,
    samples: usize,
    out: Option<PathBuf>,
    /// The sheet's path, and the run report it is made from.
    shadow: Option<(PathBuf, PathBuf)>,
    blind: bool,
}

fn run_quotes(args: QuotesArgs) -> Result<Vec<PathBuf>, DiagnoseError> {
    let sheet_path = args
        .shadow
        .as_ref()
        .map(|(sheet, _)| resolved(sheet))
        .transpose()?;
    let mut inputs: Vec<&Path> = vec![&args.records, &args.snapshots];
    inputs.extend(args.shadow.as_ref().map(|(_, report)| report.as_path()));
    let output = Output::new(
        args.out,
        "quotes",
        &Paths {
            checkouts: &[],
            inputs: &inputs,
            outputs: &sheet_path.iter().map(PathBuf::as_path).collect::<Vec<_>>(),
        },
    )?;
    let checker = quotes::Checker::new(read_json(&args.snapshots)?)
        .map_err(|e| DiagnoseError::Usage(e.to_string()))?;
    let report = quotes::check(&checker, &read_json(&args.records)?, args.samples);
    let mut written = output.emit("quotes", &report, &quotes::markdown(&report))?;
    let (Some(path), Some((_, run_report))) = (sheet_path, &args.shadow) else {
        return Ok(written);
    };
    let sheet = shadow::sheet(&read_json(run_report)?, args.blind);
    let json = serde_json::to_string_pretty(&sheet)
        .map_err(|e| DiagnoseError::Usage(e.to_string()))?
        + "\n";
    write_atomic(&path, json.as_bytes()).map_err(|source| DiagnoseError::Write {
        path: path.clone(),
        source,
    })?;
    match output {
        // stdout holds the report's JSON alone; the sheet's path goes beside it.
        Output::Stdout => eprintln!("{}", path.display()),
        Output::Folder(_) => written.push(path),
    }
    Ok(written)
}
