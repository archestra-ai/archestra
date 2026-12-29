//! The managed instructions: the text the organization adds to the app's
//! system prompt. Each launch asks for the current text and keeps it in
//! `<clientId>.prompt.md`, which the launch then passes to the app.

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use super::descriptor::Instructions;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_BODY: usize = 131_072;

/// What the answer means for the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// New text: the file holds it now.
    Text(String),
    /// No instructions, or the token is not valid any more: no file.
    Remove,
    /// No answer that says anything: the file stays as it is.
    Keep,
}

/// Asks for the instructions. The caller brings the file in line with the
/// answer ([`apply`]) once nothing else can change the setup: the request
/// runs while the screen is up, where a person can disconnect the gateway.
pub async fn ask(client: &reqwest::Client, source: &Instructions) -> Outcome {
    tokio::time::timeout(TOTAL_TIMEOUT, fetch(client, source))
        .await
        .unwrap_or(Outcome::Keep)
}

async fn fetch(client: &reqwest::Client, source: &Instructions) -> Outcome {
    let response = client
        .get(&source.url)
        .bearer_auth(&source.token)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await;
    let Ok(mut response) = response else {
        return Outcome::Keep;
    };
    let status = response.status().as_u16();
    if status == 401 || status == 403 {
        return Outcome::Remove;
    }
    if status != 200 {
        return Outcome::Keep;
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                body.extend_from_slice(&chunk);
                if body.len() > MAX_BODY {
                    return Outcome::Keep;
                }
            }
            Ok(None) => break,
            Err(_) => return Outcome::Keep,
        }
    }
    outcome_of(&body)
}

/// `{"instructions": "<text>"}` with text: write it. `null` or blank: remove.
pub fn outcome_of(body: &[u8]) -> Outcome {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return Outcome::Keep;
    };
    match value.get("instructions") {
        Some(serde_json::Value::String(text)) if !text.trim().is_empty() => {
            Outcome::Text(text.clone())
        }
        Some(serde_json::Value::String(_) | serde_json::Value::Null) => Outcome::Remove,
        _ => Outcome::Keep,
    }
}

/// Changes the file only when the text differs. A new file is private and
/// comes in whole: a temporary file next to it, then a rename.
pub fn apply(outcome: &Outcome, prompt_file: &Path) {
    match outcome {
        Outcome::Keep => {}
        Outcome::Remove => {
            let _ = std::fs::remove_file(prompt_file);
        }
        Outcome::Text(text) => {
            if std::fs::read(prompt_file).is_ok_and(|current| current == text.as_bytes()) {
                return;
            }
            let _ = write_private(prompt_file, text.as_bytes());
        }
    }
}

/// Writes a private file whole: a temporary file next to it, then a rename.
pub(super) fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let folder = path.parent().ok_or(std::io::ErrorKind::NotFound)?;
    std::fs::create_dir_all(folder)?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temporary = folder.join(format!(".{name}.{}.tmp", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_answer() {
        assert_eq!(
            outcome_of(br#"{"instructions":"Use the gateway."}"#),
            Outcome::Text("Use the gateway.".into())
        );
        assert_eq!(outcome_of(br#"{"instructions":null}"#), Outcome::Remove);
        assert_eq!(outcome_of(br#"{"instructions":"  \n"}"#), Outcome::Remove);
        assert_eq!(outcome_of(br#"{"other":1}"#), Outcome::Keep);
        assert_eq!(outcome_of(b"<html>"), Outcome::Keep);
    }

    #[test]
    fn writes_only_new_text_and_removes_on_request() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("startup").join("claude-code.prompt.md");
        apply(&Outcome::Text("one".into()), &file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "one");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        apply(&Outcome::Keep, &file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "one");
        apply(&Outcome::Text("two".into()), &file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
        apply(&Outcome::Remove, &file);
        assert!(!file.exists());
        assert_eq!(
            std::fs::read_dir(file.parent().unwrap()).unwrap().count(),
            0
        );
    }
}
