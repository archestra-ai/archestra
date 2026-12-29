//! The context file: how a download brings its Archestra. The Connect page
//! saves `archestra-context.json` beside the program:
//!
//! ```json
//! { "format": 1, "kind": "archestra-context", "baseUrl": "https://acme.example.com", "appName": "Acme AI", "deploymentId": "…" }
//! ```
//!
//! It holds no secret: this computer's link is made at the approval. A
//! browser saves a second one as `archestra-context (1).json`, so every
//! `archestra-context*.json` counts, and the newest is the one.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::bridge::config::is_secure_base_url;
use crate::connect::remote::origin_of;

/// What the name of a context file starts and ends with.
const NAME_START: &str = "archestra-context";
const NAME_END: &str = ".json";
/// The `kind` of a context file.
const KIND: &str = "archestra-context";
/// The `format` this program reads.
const FORMAT: u64 = 1;
/// The most a context file holds: more is not a context file.
const MAX_LEN: u64 = 64 * 1024;

/// A context file, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextFile {
    pub path: PathBuf,
    /// The origin of the deployment.
    pub base_url: String,
    pub app_name: Option<String>,
    pub deployment_id: Option<String>,
}

/// The newest context file in `folder`, by its modification time.
pub fn find(folder: &Path) -> Option<PathBuf> {
    fs::read_dir(folder)
        .ok()?
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(NAME_START) && name.ends_with(NAME_END))
        })
        .filter_map(|entry| {
            let metadata = entry.metadata().ok().filter(fs::Metadata::is_file)?;
            Some((metadata.modified().ok()?, entry.path()))
        })
        .max()
        .map(|(_, path)| path)
}

/// Reads a context file. The error is why it is not one, for a person.
pub fn read(path: &Path) -> Result<ContextFile, String> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(MAX_LEN + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("it cannot be read ({error})"))?;
    if bytes.len() as u64 > MAX_LEN {
        return Err("it is too large for a context file".to_owned());
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| "it is not a context file".to_owned())?;
    if value.get("kind").and_then(Value::as_str) != Some(KIND) {
        return Err("it is not a context file".to_owned());
    }
    match value.get("format").and_then(Value::as_u64) {
        Some(FORMAT) => {}
        Some(format) if format > FORMAT => {
            return Err("it is for a newer archestra. Run `archestra update`".to_owned());
        }
        _ => return Err("it is not a context file".to_owned()),
    }
    let text = |name: &str| {
        value
            .get(name)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let given = text("baseUrl").ok_or_else(|| "it names no address".to_owned())?;
    let base_url = origin_of(&given);
    if !is_secure_base_url(&base_url) {
        return Err(format!(
            "{given} is not an address archestra can use. It must start with https:// (http:// works only for this computer)"
        ));
    }
    Ok(ContextFile {
        path: path.to_owned(),
        base_url,
        app_name: text("appName"),
        deployment_id: text("deploymentId"),
    })
}

/// Deletes a context file that did its work, so that a later download does
/// not meet an old one. A file that cannot be deleted stays: nothing
/// depends on it.
pub fn delete(path: &Path) {
    let _ = fs::remove_file(path);
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, SystemTime};

    use super::*;

    fn write(folder: &Path, name: &str, text: &str) -> PathBuf {
        let path = folder.join(name);
        fs::write(&path, text).expect("write");
        path
    }

    fn set_time(path: &Path, seconds_ago: u64) {
        let file = fs::File::options().write(true).open(path).expect("open");
        file.set_modified(SystemTime::now() - Duration::from_secs(seconds_ago))
            .expect("time");
    }

    const GOOD: &str = r#"{ "format": 1, "kind": "archestra-context", "baseUrl": "https://Acme.Example.com/", "appName": "Acme AI", "deploymentId": "d-1" }"#;

    #[test]
    fn the_newest_context_file_of_the_folder_is_the_one() {
        let folder = tempfile::tempdir().expect("folder");
        assert_eq!(find(folder.path()), None);
        let first = write(folder.path(), "archestra-context.json", GOOD);
        let second = write(folder.path(), "archestra-context (1).json", GOOD);
        write(folder.path(), "archestra.json", GOOD);
        write(folder.path(), "archestra-context.json.txt", GOOD);
        fs::create_dir(folder.path().join("archestra-context-folder.json")).expect("folder");
        set_time(&first, 60);
        set_time(&second, 10);
        assert_eq!(find(folder.path()), Some(second.clone()));
        set_time(&first, 1);
        assert_eq!(find(folder.path()), Some(first.clone()));

        assert_eq!(
            read(&first),
            Ok(ContextFile {
                path: first.clone(),
                base_url: "https://acme.example.com".to_owned(),
                app_name: Some("Acme AI".to_owned()),
                deployment_id: Some("d-1".to_owned()),
            })
        );
        delete(&first);
        assert!(!first.exists());
        delete(&first);
        assert_eq!(find(folder.path()), Some(second));
    }

    #[test]
    fn what_is_not_a_context_file_says_why() {
        let folder = tempfile::tempdir().expect("folder");
        for (text, reason) in [
            ("{", "it is not a context file"),
            (
                r#"{"format": 1, "kind": "other", "baseUrl": "https://a.example"}"#,
                "it is not a context file",
            ),
            (
                r#"{"format": 2, "kind": "archestra-context", "baseUrl": "https://a.example"}"#,
                "it is for a newer archestra",
            ),
            (
                r#"{"format": 1, "kind": "archestra-context"}"#,
                "it names no address",
            ),
            (
                r#"{"format": 1, "kind": "archestra-context", "baseUrl": "http://a.example.com"}"#,
                "http://a.example.com is not an address archestra can use",
            ),
        ] {
            let path = write(folder.path(), "archestra-context.json", text);
            let error = read(&path).expect_err(text);
            assert!(error.starts_with(reason), "{text}: {error}");
        }
        let large = format!(
            r#"{{"format": 1, "kind": "archestra-context", "baseUrl": "https://a.example", "x": "{}"}}"#,
            "a".repeat(70 * 1024)
        );
        let path = write(folder.path(), "archestra-context.json", &large);
        assert_eq!(
            read(&path),
            Err("it is too large for a context file".to_owned())
        );
        assert!(read(&folder.path().join("missing.json")).is_err());
        // An address on this computer is fine over http.
        let path = write(
            folder.path(),
            "archestra-context.json",
            r#"{"format": 1, "kind": "archestra-context", "baseUrl": "http://127.0.0.1:3611"}"#,
        );
        assert_eq!(
            read(&path).map(|file| file.base_url),
            Ok("http://127.0.0.1:3611".to_owned())
        );
    }
}
