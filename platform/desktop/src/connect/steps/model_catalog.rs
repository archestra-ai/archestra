//! The `codexModelCatalog` step: Codex's model catalog with direct tool
//! calls for every model, as a file that `config.toml` names
//! (`model_catalog_json`). The ChatGPT desktop app runs Codex with no shell
//! around it, so nothing can pass it the arguments that Codex's launch
//! check passes ([`crate::startup_check::catalog`]): its setup keeps the
//! catalog in Codex's folder instead.
//!
//! The catalog is Codex's own: the one it last downloaded with the
//! person's sign-in (`models_cache.json` in its folder), else the one the
//! `codex` program came with. The step reads no sign-in and runs no
//! download: Codex keeps its cache up to date itself. Only the list of
//! models goes into the file, with each model's `tool_mode` set to
//! `"direct"` and `supports_search_tool` to false.
//!
//! While `config.toml` names the file, Codex takes its models from it and
//! downloads no list of its own, so the list is the one of the connect. A
//! model that comes later shows after a disconnect, a start of Codex and a
//! connect: the plan's ending says so.
//!
//! The file is written and undone as a `fileWrite` step's.

use std::path::Path;

use serde_json::Value;

use super::{Record, StepCx};
use crate::connect::command::{CommandEnv, CommandRunner};
use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::paths::Base;
use crate::connect::plan::{FileMode, FileWrite, ModelCatalog, Step};
use crate::connect::progress::Line;

/// What Codex keeps of its last download, in its folder.
const DOWNLOAD_CACHE: &str = "models_cache.json";
/// The catalog the program came with.
const BUNDLED_ARGUMENTS: [&str; 3] = ["debug", "models", "--bundled"];

/// What the person reads when the catalog is the one `codex` came with.
pub(crate) const BUNDLED_WARNING: &str = "Codex has not downloaded its model list on this computer, so this setup uses the list that codex came with. To list newer models, disconnect, start Codex once, then connect again.";

/// A catalog, and where it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Built {
    pub bytes: Vec<u8>,
    /// From Codex's last download. `false`: the one the program came with.
    pub downloaded: bool,
}

pub(super) fn apply(
    step: &Step,
    catalog: &ModelCatalog,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let path = cx.path(&catalog.path)?;
    let home = cx
        .paths
        .get(Base::CodexHome)
        .map(Path::to_path_buf)
        .or_else(|| path.parent().map(Path::to_path_buf))
        .ok_or_else(|| StepError::Failed("Codex's home folder is not known".to_owned()))?;
    let built =
        build(cx.runner, &cx.app.command, cx.command_env, &home).map_err(StepError::Failed)?;
    if !built.downloaded {
        cx.progress.line(Line::Warn(BUNDLED_WARNING.to_owned()));
    }
    let content = String::from_utf8(built.bytes)
        .map_err(|_| StepError::Failed("the model list is not text".to_owned()))?;
    let write = FileWrite {
        path: catalog.path.clone(),
        content,
        mode: FileMode::Private,
    };
    super::file_write::apply(step, &write, cx, record)
}

/// Codex's catalog with direct tool calls for every model: the one Codex
/// last downloaded, else the one `command` came with. `Err`: what a person
/// reads when there is none.
pub(crate) fn build(
    runner: &dyn CommandRunner,
    command: &str,
    env: &CommandEnv,
    codex_home: &Path,
) -> Result<Built, String> {
    if let Some(bytes) = std::fs::read(codex_home.join(DOWNLOAD_CACHE))
        .ok()
        .and_then(|bytes| direct_catalog(&bytes))
    {
        return Ok(Built {
            bytes,
            downloaded: true,
        });
    }
    let program = runner
        .find(command, env)
        .ok_or_else(|| format!("archestra could not find `{command}` on the PATH"))?;
    let arguments: Vec<String> = BUNDLED_ARGUMENTS.map(str::to_owned).to_vec();
    runner
        .run(&program, &arguments, env)
        .ok()
        .filter(|output| output.success)
        .and_then(|output| direct_catalog(output.output.as_bytes()))
        .map(|bytes| Built {
            bytes,
            downloaded: false,
        })
        .ok_or_else(|| {
            format!(
                "`{command} debug models --bundled` gave no model list, so ChatGPT could not be set up to call each tool itself. Update Codex, then try again"
            )
        })
}

/// `true` when the file is a model catalog with direct tool calls for
/// every model, as this step writes it.
pub(crate) fn is_direct_catalog_file(path: &Path) -> bool {
    std::fs::read(path).is_ok_and(|bytes| is_direct_catalog(&bytes))
}

fn is_direct_catalog(bytes: &[u8]) -> bool {
    serde_json::from_slice::<Value>(bytes)
        .ok()
        .and_then(|catalog| {
            let models = catalog.get("models")?.as_array()?;
            Some(
                !models.is_empty()
                    && models.iter().all(|model| {
                        model.get("tool_mode").and_then(Value::as_str) == Some("direct")
                    }),
            )
        })
        .unwrap_or(false)
}

/// The models of the JSON value at the start of `bytes` (a command prints
/// its stdout, then its stderr), alone in a catalog, with direct tool calls
/// for each. The rest of Codex's cache (who downloaded it) stays out.
fn direct_catalog(bytes: &[u8]) -> Option<Vec<u8>> {
    let value = serde_json::Deserializer::from_slice(bytes)
        .into_iter::<Value>()
        .next()?
        .ok()?;
    let models = value.get("models")?.clone();
    let catalog = serde_json::json!({ "models": models });
    crate::startup_check::catalog::direct_catalog(&serde_json::to_vec(&catalog).ok()?)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Mutex;

    use super::*;
    use crate::connect::command::CommandOutput;

    const BUNDLED: &str =
        r#"{"models":[{"slug":"gpt-5","tool_mode":"code_mode_only","supports_search_tool":true}]}"#;
    const CACHE: &str = r#"{"fetched_at":"2026-12-21T21:07:36Z","identity":{"account":"someone"},"models":[{"slug":"gpt-6","tool_mode":"code_mode_only","supports_search_tool":true}]}"#;

    /// A stand-in for `codex` that answers `debug models --bundled`.
    struct Codex {
        runs: Mutex<Vec<Vec<String>>>,
    }

    impl CommandRunner for Codex {
        fn find(&self, name: &str, _: &CommandEnv) -> Option<PathBuf> {
            (name == "codex").then(|| PathBuf::from("/bin/codex"))
        }

        fn run(&self, _: &Path, args: &[String], _: &CommandEnv) -> std::io::Result<CommandOutput> {
            self.runs.lock().expect("runs").push(args.to_vec());
            Ok(CommandOutput {
                success: true,
                code: Some(0),
                // A warning on stderr comes after the catalog.
                output: format!("{BUNDLED}\nwarning: something on stderr\n"),
            })
        }
    }

    fn codex() -> Codex {
        Codex {
            runs: Mutex::new(Vec::new()),
        }
    }

    fn models(bytes: &[u8]) -> Value {
        serde_json::from_slice(bytes).expect("catalog")
    }

    #[test]
    fn the_catalog_is_codexs_last_download_with_direct_tool_calls_and_nothing_else() {
        let home = tempfile::tempdir().expect("home");
        std::fs::write(home.path().join(DOWNLOAD_CACHE), CACHE).expect("cache");
        let runner = codex();
        let built = build(&runner, "codex", &CommandEnv::default(), home.path()).expect("built");
        assert!(built.downloaded);
        assert_eq!(
            models(&built.bytes),
            serde_json::json!({"models":[{"slug":"gpt-6","tool_mode":"direct","supports_search_tool":false}]})
        );
        assert!(is_direct_catalog(&built.bytes));
        // No command ran, and Codex's cache is as it was.
        assert!(runner.runs.lock().expect("runs").is_empty());
        assert_eq!(
            std::fs::read_to_string(home.path().join(DOWNLOAD_CACHE)).expect("cache"),
            CACHE
        );
    }

    #[test]
    fn with_no_download_the_catalog_is_the_one_codex_came_with() {
        let home = tempfile::tempdir().expect("home");
        // A cache Codex left half written counts as none.
        std::fs::write(home.path().join(DOWNLOAD_CACHE), "{\"models\":").expect("cache");
        let runner = codex();
        let built = build(&runner, "codex", &CommandEnv::default(), home.path()).expect("built");
        assert!(!built.downloaded);
        assert_eq!(
            models(&built.bytes)["models"][0]["slug"],
            serde_json::json!("gpt-5")
        );
        assert_eq!(
            *runner.runs.lock().expect("runs"),
            [BUNDLED_ARGUMENTS.map(str::to_owned).to_vec()]
        );
    }

    #[test]
    fn a_missing_codex_and_an_empty_catalog_say_why() {
        let home = tempfile::tempdir().expect("home");
        let error =
            build(&codex(), "codexx", &CommandEnv::default(), home.path()).expect_err("no program");
        assert_eq!(error, "archestra could not find `codexx` on the PATH");
        assert_eq!(direct_catalog(b"{\"models\":[]}"), None);
        assert_eq!(direct_catalog(b"Error: not signed in"), None);
        assert!(!is_direct_catalog(BUNDLED.as_bytes()));
    }
}
