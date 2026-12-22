//! The network calls of Claude Desktop's steps: the check of a credential
//! of the LLM proxy, and the revision of the marketplace.
//!
//! A step is not async. Each call runs on a thread of its own with a small
//! runtime, so it works wherever the step runs. No call follows a redirect:
//! a credential never goes to another host.

use std::future::Future;
use std::time::Duration;

use serde_json::{Value, json};

use super::{Check, Checked};
use crate::connect::plan::PROGRAM_VERSION;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// Runs `work` to its end on a thread of its own.
pub(super) fn block_on<T, F>(
    work: impl FnOnce(reqwest::Client) -> F + Send + 'static,
) -> Result<T, String>
where
    T: Send + 'static,
    F: Future<Output = Result<T, String>>,
{
    let run = move || -> Result<T, String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| format!("archestra could not start its network client: {error}"))?;
        let client = reqwest::Client::builder()
            .user_agent(format!("archestra/{PROGRAM_VERSION}"))
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| format!("archestra could not start its network client: {error}"))?;
        runtime.block_on(work(client))
    };
    std::thread::Builder::new()
        .name("desktop-network".to_owned())
        .spawn(run)
        .map_err(|error| format!("archestra could not start its network client: {error}"))?
        .join()
        .map_err(|_| "archestra's network client stopped".to_owned())?
}

/// One small request to the LLM proxy, as Claude Desktop sends its own:
/// the headers of the setup, and the credential as a bearer token.
pub(super) fn check(check: &Check<'_>) -> Checked {
    let url = format!("{}/v1/messages", check.url.trim_end_matches('/'));
    let headers = check.headers.clone();
    let token = check.token.to_owned();
    let subscription = check.subscription;
    let body = json!({
        "model": check.model,
        "max_tokens": 8,
        "messages": [{ "role": "user", "content": "Reply with exactly OK." }],
    })
    .to_string();
    let session = super::uuid4();
    let answered = block_on(move |client| async move {
        let mut request = client
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header("anthropic-version", "2023-06-01")
            // The proxy groups the requests of one session by this id.
            .header("X-Claude-Code-Session-Id", session)
            .bearer_auth(token);
        for (name, value) in &headers {
            request = request.header(name.as_str(), value.as_str());
        }
        let response = request
            .body(body)
            .send()
            .await
            .map_err(|error| format!("The LLM proxy did not answer: {}", plain(&error)))?;
        let status = response.status().as_u16();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("The LLM proxy did not answer: {}", plain(&error)))?;
        Ok((status, bytes))
    });
    match answered {
        Err(reason) => Checked::Failed(reason),
        Ok((status, bytes)) => verdict(status, &bytes, subscription),
    }
}

/// What an answer of the LLM proxy says of the credential that was sent.
///
/// A 401 says that the credential is not taken (one that ended, or was
/// never one), and so does a 403 that the provider itself gave (a
/// subscription that its owner took back): the sign-in then gives a new
/// one. The proxy's own refusals have another reason, and say nothing of
/// the credential: a 403 (an account that is off, a model that the person
/// may not use), and, for a subscription, a 401. The proxy does not judge
/// a subscription, which only the provider knows: its own 401 is of the
/// program's sign-in that goes with it, and a new sign-in to Claude would
/// change nothing. Such a run ends with the proxy's words, like any other
/// failure.
fn verdict(status: u16, body: &[u8], subscription: bool) -> Checked {
    let error = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|answer| answer.get("error").cloned());
    let text = |name: &str| {
        error
            .as_ref()
            .and_then(|error| error.get(name))
            .and_then(Value::as_str)
    };
    // The proxy passes a provider's answer on as it is, with the
    // provider's type of error; its own errors have its own types.
    let own = text("type").is_some_and(|kind| kind.starts_with(OWN_ERROR) || kind == OWN_UNKNOWN);
    let refused = |status: u16| match text("message")
        .map(one_line)
        .filter(|said| !said.is_empty())
    {
        Some(said) => Checked::Failed(format!(
            "The LLM proxy refused the check ({status}): {said}"
        )),
        None => Checked::Failed(format!(
            "The LLM proxy refused the check ({status}). Check your access to the proxy and to the model"
        )),
    };
    match status {
        401 if subscription && own => refused(401),
        401 => Checked::Refused,
        403 if text("type") == Some(PROVIDER_REFUSAL) => Checked::Refused,
        403 => refused(403),
        status if !(200..300).contains(&status) => Checked::Failed(format!(
            "The LLM proxy answered the check with an error ({status}). Check the access to the model, the quota and the routing of the proxy"
        )),
        _ => {
            let completion = serde_json::from_slice::<Value>(body).is_ok_and(|answer| {
                answer.get("type").and_then(Value::as_str) == Some("message")
                    && answer
                        .get("content")
                        .and_then(Value::as_array)
                        .is_some_and(|content| !content.is_empty())
            });
            if completion {
                Checked::Accepted
            } else {
                Checked::Failed("The LLM proxy returned no completion to the check".to_owned())
            }
        }
    }
}

/// What the types of the proxy's own errors start with (`api_...`), and
/// the one that does not.
const OWN_ERROR: &str = "api_";
const OWN_UNKNOWN: &str = "unknown_api_error";

/// The error type of a provider that refuses the credential itself
/// (Anthropic's 403, which the proxy passes on as it is).
const PROVIDER_REFUSAL: &str = "permission_error";

/// The longest message of the proxy that a line of the run repeats.
const SAID_LIMIT: usize = 200;

/// A message of the proxy as one short line, with no control character and
/// no full stop at its end (the run adds its own).
fn one_line(message: &str) -> String {
    let line: String = message
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(SAID_LIMIT)
        .collect();
    line.trim().trim_end_matches('.').to_owned()
}

/// The commit that `HEAD` of the Git repository at `clone_url` names, from
/// the list of its references (`info/refs` of Git's HTTP protocol).
pub(super) fn head_revision(clone_url: &str) -> Result<String, String> {
    const NOT_REACHED: &str =
        "archestra could not reach the shared marketplace. Check the network, then try again";
    let mut url = reqwest::Url::parse(clone_url)
        .map_err(|_| "the address of the shared marketplace is not a URL".to_owned())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(
            "Claude Desktop needs a link of a snapshot for the shared marketplace, and this address holds a sign-in"
                .to_owned(),
        );
    }
    let path = format!("{}/info/refs", url.path().trim_end_matches('/'));
    url.set_path(&path);
    url.set_query(Some("service=git-upload-pack"));
    let refs = block_on(move |client| async move {
        let response = client
            .get(url)
            .send()
            .await
            .map_err(|_| NOT_REACHED.to_owned())?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!(
                "the shared marketplace answered with an error ({})",
                status.as_u16()
            ));
        }
        response.bytes().await.map_err(|_| NOT_REACHED.to_owned())
    })?;
    head_of(&refs).ok_or_else(|| "the shared marketplace did not name a Git revision".to_owned())
}

/// The commit of `HEAD` in the answer of `info/refs`: 40 hexadecimal
/// digits, a space and `HEAD`, which a NUL (the capabilities follow) or the
/// end of the line ends.
fn head_of(refs: &[u8]) -> Option<String> {
    const NAME: &[u8] = b" HEAD";
    let mut from = 0;
    while let Some(found) = refs[from..]
        .windows(NAME.len())
        .position(|window| window == NAME)
    {
        let at = from + found;
        let ends = matches!(refs.get(at + NAME.len()), Some(0 | b'\n'));
        if ends && at >= 40 {
            let hash = &refs[at - 40..at];
            if hash
                .iter()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
            {
                return String::from_utf8(hash.to_vec()).ok();
            }
        }
        from = at + NAME.len();
    }
    None
}

/// An error of the client with no address in it: an address can hold the
/// link of a snapshot.
pub(super) fn plain(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "it took too long".to_owned()
    } else if error.is_connect() {
        "no connection".to_owned()
    } else {
        "the request did not go through".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A credential that is not taken asks for a new sign-in, also one
    /// that its owner took back. A proxy that fails for another reason
    /// does not: the credential may work.
    #[test]
    fn only_a_credential_that_is_not_taken_is_refused() {
        let message = br#"{"type":"message","content":[{"type":"text","text":"OK"}]}"#;
        // The same for a key of Archestra and for a subscription, but for
        // the proxy's own 401.
        for subscription in [false, true] {
            let verdict = |status, body: &[u8]| verdict(status, body, subscription);
            only_the_credential_is_refused(&verdict, message);
        }
        let own = br#"{"error":{"type":"api_authentication_error","message":"Invalid LLM OAuth access token."}}"#;
        // A key of Archestra is the proxy's to judge: it is not taken.
        assert_eq!(verdict(401, own, false), Checked::Refused);
        // A subscription is not: that 401 is of the program's sign-in, and
        // a new sign-in to Claude would change nothing.
        assert_eq!(
            verdict(401, own, true),
            Checked::Failed(
                "The LLM proxy refused the check (401): Invalid LLM OAuth access token".to_owned()
            )
        );
    }

    fn only_the_credential_is_refused(verdict: &dyn Fn(u16, &[u8]) -> Checked, message: &[u8]) {
        assert_eq!(verdict(200, message), Checked::Accepted);
        assert_eq!(verdict(401, b"{}"), Checked::Refused);
        // The provider's own refusals, as the proxy passes them on.
        let ended = br#"{"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}"#;
        assert_eq!(verdict(401, ended), Checked::Refused);
        let revoked = br#"{"type":"error","error":{"type":"permission_error","message":"OAuth token has been revoked."}}"#;
        assert_eq!(verdict(403, revoked), Checked::Refused);
        // The proxy's own refusal says nothing of the credential: the run
        // ends with its words, and opens no sign-in to Claude.
        let own = br#"{"error":{"type":"api_authorization_error","message":"Your account was deactivated\nin your identity provider."}}"#;
        assert_eq!(
            verdict(403, own),
            Checked::Failed(
                "The LLM proxy refused the check (403): Your account was deactivated in your identity provider"
                    .to_owned()
            )
        );
        assert!(matches!(verdict(403, b"not json"), Checked::Failed(_)));
        for status in [400, 404, 429, 500, 502, 529] {
            assert!(
                matches!(verdict(status, message), Checked::Failed(_)),
                "{status}"
            );
        }
        assert!(matches!(verdict(200, b"{}"), Checked::Failed(_)));
    }

    #[test]
    fn the_revision_of_head_is_read_from_the_references() {
        let hash = "0123456789abcdef0123456789abcdef01234567";
        let first = format!(
            "001e# service=git-upload-pack\n000000f5{hash} HEAD\0multi_ack symref=HEAD:refs/heads/main\n003d{hash} refs/heads/main\n0000"
        );
        assert_eq!(head_of(first.as_bytes()).as_deref(), Some(hash));
        let plain = format!("0032{hash} HEAD\n0000");
        assert_eq!(head_of(plain.as_bytes()).as_deref(), Some(hash));
        // A branch named after HEAD, an upper-case hash and no hash name none.
        assert_eq!(head_of(format!("{hash} HEADS\n").as_bytes()), None);
        assert_eq!(
            head_of(format!("{} HEAD\n", hash.to_uppercase()).as_bytes()),
            None
        );
        assert_eq!(head_of(b"0000"), None);
        assert_eq!(head_of(b" HEAD\n"), None);
    }
}
