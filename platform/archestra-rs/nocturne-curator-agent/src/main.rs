//! stdin: one `CuratorInput` JSON. stdout: one `CuratorOutput` JSON, only on success.
//! Exit 0 on success, 2 on invalid input, 3 when it got stuck, 1 on any other failure (reason on stderr).

use std::io::{Read, Write};
use std::process::ExitCode;

use nocturne_curator_agent::{CuratorError, ipc::CuratorInput, run};

#[tokio::main]
async fn main() -> ExitCode {
    let mut raw = String::new();
    if let Err(err) = std::io::stdin().read_to_string(&mut raw) {
        eprintln!("cannot read stdin: {err}");
        return ExitCode::from(2);
    }
    let input: CuratorInput = match serde_json::from_str(&raw) {
        Ok(input) => input,
        Err(err) => {
            eprintln!("invalid input: {err}");
            return ExitCode::from(2);
        }
    };
    let output = match run(input).await {
        Ok(output) => output,
        Err(err) => {
            eprintln!("{err}");
            return match err {
                CuratorError::InvalidInput(_) => ExitCode::from(2),
                CuratorError::Stalled(_) => ExitCode::from(3),
                _ => ExitCode::FAILURE,
            };
        }
    };
    let encoded = serde_json::to_string(&output).expect("CuratorOutput always serializes");
    let mut stdout = std::io::stdout().lock();
    match writeln!(stdout, "{encoded}").and_then(|()| stdout.flush()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("cannot write stdout: {err}");
            ExitCode::FAILURE
        }
    }
}
