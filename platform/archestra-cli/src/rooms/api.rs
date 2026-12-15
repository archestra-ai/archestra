//! The calls to Archestra for rooms, under `/api/rooms`. Nothing a call
//! brings is kept: a room is read when it is needed.
//!
//! The API key goes in the `Authorization` header of a request to the
//! connected address and nowhere else: redirects are not followed, and no
//! error text holds the key. An answer that lacks what the API promises is an
//! error, never an empty result.

use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::text::{FileRef, Message, clip, or_default};

/// How long a call that changes something, or moves a file, may take.
pub(crate) const WRITE: Duration = Duration::from_secs(10);
/// How long a call that only reads may take: a prompt or a command waits
/// for it.
pub(crate) const READ: Duration = Duration::from_secs(3);
/// The most bytes the files of one post hold together, and the largest
/// file fetched.
pub(crate) const POST_BYTES_MAX: u64 = 25 * 1024 * 1024;
/// The largest answer read that is not a file.
const ANSWER_MAX: usize = 8 * 1024 * 1024;
/// Messages one call gives at most.
pub(crate) const READ_MAX: usize = 200;

/// Why a call failed.
#[derive(Debug, thiserror::Error)]
pub enum Failure {
    /// Archestra answered with this status and reason.
    #[error("Archestra answered {0}: {1}")]
    Status(u16, String),
    /// No answer came, or one that cannot be read.
    #[error("Archestra did not answer: {0}")]
    Network(String),
}

impl Failure {
    /// The call may or may not have been done: no answer came, or the
    /// server failed on its side. A refusal (4xx) did nothing.
    pub(crate) fn unsure(&self) -> bool {
        match self {
            Self::Status(code, _) => *code >= 500,
            Self::Network(_) => true,
        }
    }

    pub(crate) fn is_status(&self, status: u16) -> bool {
        matches!(self, Self::Status(code, _) if *code == status)
    }
}

/// A room as Archestra gives it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Room {
    pub id: String,
    pub name: String,
    #[serde(default, deserialize_with = "or_default")]
    pub topic: String,
    /// Only the person who made it reaches it.
    #[serde(default)]
    pub private: bool,
}

/// The fields of a room to set, in the body of a request: those given.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fields<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub private: Option<bool>,
}

/// Who the key belongs to.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Me {
    pub user_name: String,
}

/// The answer of `GET /api/rooms`: the person, and the rooms they are in.
#[derive(Debug, Deserialize)]
pub(crate) struct RoomList {
    pub me: Me,
    pub rooms: Vec<Room>,
}

/// The body of `POST /api/rooms/:roomId/messages`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewMessage<'a> {
    pub client_request_id: &'a str,
    pub sender_label: &'a str,
    pub body: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_seq: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub file_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Posted {
    seq: u64,
}

/// One answer of `GET /api/rooms/:roomId/messages`.
#[derive(Debug, Deserialize)]
pub(crate) struct Page {
    pub messages: Vec<Message>,
    /// The seq of the room's last message, 0 for none.
    pub head: u64,
}

/// A thread of a room: the message that starts it, how many replies it has,
/// and the seq of its last message.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Thread {
    pub message: Message,
    pub replies: u64,
    pub last_seq: u64,
}

#[derive(Deserialize)]
struct Threads {
    threads: Vec<Thread>,
}

/// The base address to keep for `url`: `https://`, or `http://` for this
/// machine only, as a key sent in the clear must not leave it.
pub(crate) fn base(url: &str) -> Result<String, String> {
    let url = url.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(url).map_err(|_| format!("{url:?} is not a URL"))?;
    let host = parsed.host_str().unwrap_or("");
    let local = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
    let ok = match parsed.scheme() {
        "https" => !host.is_empty(),
        "http" => local,
        _ => false,
    };
    if !ok {
        return Err(format!(
            "the URL must start with https:// (http:// only for this machine); {url:?} does not"
        ));
    }
    let plain = parsed.query().is_none()
        && parsed.fragment().is_none()
        && matches!(parsed.path(), "" | "/")
        && parsed.username().is_empty()
        && parsed.password().is_none();
    if !plain {
        return Err(
            "give the address of Archestra alone, such as https://archestra.example.com".to_owned(),
        );
    }
    Ok(url.to_owned())
}

/// A string as one part of a URL path or a query value.
fn encode(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            out.push(byte as char);
        } else {
            out += &format!("%{byte:02X}");
        }
    }
    out
}

/// A login that cannot give an access token, as the failure of a call.
fn login_failure(error: crate::login::LoginError) -> Failure {
    match error {
        crate::login::LoginError::Ended | crate::login::LoginError::NotLoggedIn => {
            Failure::Status(401, error.to_string())
        }
        error => Failure::Network(error.to_string()),
    }
}

pub(crate) struct Client {
    http: reqwest::Client,
    base: String,
    /// The value of the `Authorization` header: an API key, or `Bearer` and
    /// the access token of `archestra login`.
    key: String,
    /// The home folder, when the calls use the login: a call Archestra
    /// refuses with 401 is made again with a new access token.
    login: Option<std::path::PathBuf>,
    /// The part of the path before each call's own, such as `/api/rooms`.
    prefix: &'static str,
}

impl Client {
    /// A client whose every call takes at most `deadline`.
    pub(crate) fn new(base: &str, key: &str, deadline: Duration) -> Result<Self, Failure> {
        Self::under("/api/rooms", base, key, deadline)
    }

    /// A client for the API under `prefix`, such as `/api/dreamer`.
    pub(crate) fn under(
        prefix: &'static str,
        base: &str,
        key: &str,
        deadline: Duration,
    ) -> Result<Self, Failure> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("archestra-cli/", env!("CARGO_PKG_VERSION")))
            .timeout(deadline)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| Failure::Network(error.to_string()))?;
        Ok(Self {
            http,
            base: base.to_owned(),
            key: key.to_owned(),
            login: None,
            prefix,
        })
    }

    /// A client for the API under `prefix` that acts with the login of
    /// `archestra login`.
    pub(crate) async fn with_login(
        prefix: &'static str,
        home: &std::path::Path,
        base: &str,
        deadline: Duration,
    ) -> Result<Self, Failure> {
        let key = crate::login::authorization(home, false)
            .await
            .map_err(login_failure)?;
        let mut client = Self::under(prefix, base, &key, deadline)?;
        client.login = Some(home.to_owned());
        Ok(client)
    }

    /// Text that may be shown: without the key, should anything echo it.
    fn shown(&self, text: &str) -> String {
        clip(text.replace(&self.key, "(the key)").trim(), 300)
    }

    /// Makes one call and returns the body of a 2xx answer, at most `max`
    /// bytes. What the answer means is settled by its status before its body
    /// is read: a refusal whose reason cannot be read is still that refusal.
    pub(crate) async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<(&str, Vec<u8>)>,
        max: usize,
    ) -> Result<Vec<u8>, Failure> {
        let url = format!("{}{}{path}", self.base, self.prefix);
        let network = |error: reqwest::Error| Failure::Network(self.shown(&error.to_string()));
        let mut key = self.key.clone();
        let mut renewed = false;
        let mut answer = loop {
            let mut request = self
                .http
                .request(method.clone(), &url)
                .header(reqwest::header::AUTHORIZATION, &key);
            if let Some((kind, bytes)) = &body {
                request = request
                    .header(reqwest::header::CONTENT_TYPE, *kind)
                    .body(bytes.clone());
            }
            let answer = request.send().await.map_err(network)?;
            // The access token of the login can end before its time: the
            // person signed out of the browser that approved it. A new one
            // comes from the refresh token, one time.
            match &self.login {
                Some(home) if answer.status().as_u16() == 401 && !renewed => {
                    key = crate::login::authorization(home, true)
                        .await
                        .map_err(login_failure)?;
                    renewed = true;
                }
                _ => break answer,
            }
        };
        let status = answer.status().as_u16();
        if (300..400).contains(&status) {
            return Err(Failure::Status(
                status,
                "a redirect, which is not followed; connect to the address it leads to".to_owned(),
            ));
        }
        let limit = if (200..300).contains(&status) {
            max
        } else {
            ANSWER_MAX
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = answer.chunk().await.map_err(network)? {
            if bytes.len() + chunk.len() > limit {
                return Err(Failure::Network("an answer that is too large".to_owned()));
            }
            bytes.extend_from_slice(&chunk);
        }
        if (200..300).contains(&status) {
            return Ok(bytes);
        }
        // An `ApiError`: {"error": {"message": ...}}.
        let text = String::from_utf8_lossy(&bytes);
        let said = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|value| value["error"]["message"].as_str().map(str::to_owned))
            .unwrap_or_else(|| text.into_owned());
        Err(Failure::Status(status, self.shown(&said)))
    }

    async fn json<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> Result<T, Failure> {
        let body = body.map(|bytes| ("application/json", bytes));
        let bytes = self.call(method, path, body, ANSWER_MAX).await?;
        serde_json::from_slice(&bytes).map_err(|error| {
            Failure::Network(format!(
                "an answer that is not what the API gives ({error})"
            ))
        })
    }

    /// The person, and the rooms they are in: every room of the
    /// organization that is not private, and the private ones they made.
    pub(crate) async fn rooms(&self) -> Result<RoomList, Failure> {
        self.json(reqwest::Method::GET, "", None).await
    }

    /// Makes a room.
    pub(crate) async fn create(&self, fields: &Fields<'_>) -> Result<Room, Failure> {
        let body = serde_json::to_vec(fields).expect("fields are JSON");
        self.json(reqwest::Method::POST, "", Some(body)).await
    }

    /// Sets the fields given of a room; anyone in it may.
    pub(crate) async fn set(&self, room: &str, fields: &Fields<'_>) -> Result<Room, Failure> {
        let body = serde_json::to_vec(fields).expect("fields are JSON");
        let path = format!("/{}", encode(room));
        self.json(reqwest::Method::PATCH, &path, Some(body)).await
    }

    /// Posts a message and returns its seq in the room.
    pub(crate) async fn post(&self, room: &str, message: &NewMessage<'_>) -> Result<u64, Failure> {
        let body = serde_json::to_vec(message).expect("a message is JSON");
        let path = format!("/{}/messages", encode(room));
        let posted: Posted = self.json(reqwest::Method::POST, &path, Some(body)).await?;
        Ok(posted.seq)
    }

    /// The messages after `after`, in order, at most `limit` (1 to 200),
    /// and where the room ends. With `thread`, only the message that starts
    /// that thread and the replies to it.
    pub(crate) async fn messages(
        &self,
        room: &str,
        after: u64,
        limit: usize,
        thread: Option<u64>,
    ) -> Result<Page, Failure> {
        let mut path = format!("/{}/messages?after={after}&limit={limit}", encode(room));
        if let Some(thread) = thread {
            path += &format!("&thread={thread}");
        }
        self.json(reqwest::Method::GET, &path, None).await
    }

    /// The threads of a room, the one with the newest message first, at
    /// most `limit`.
    pub(crate) async fn threads(&self, room: &str, limit: u64) -> Result<Vec<Thread>, Failure> {
        let path = format!("/{}/threads?limit={limit}", encode(room));
        let list: Threads = self.json(reqwest::Method::GET, &path, None).await?;
        Ok(list.threads)
    }

    /// Uploads a file for a message to come. The same `request` gives the
    /// same file.
    pub(crate) async fn upload(
        &self,
        room: &str,
        name: &str,
        request: &str,
        bytes: Vec<u8>,
    ) -> Result<FileRef, Failure> {
        let path = format!(
            "/{}/files?name={}&clientRequestId={}",
            encode(room),
            encode(name),
            encode(request)
        );
        let body = Some(("application/octet-stream", bytes));
        let answer = self
            .call(reqwest::Method::PUT, &path, body, ANSWER_MAX)
            .await?;
        serde_json::from_slice(&answer).map_err(|error| {
            Failure::Network(format!(
                "an answer that is not what the API gives ({error})"
            ))
        })
    }

    pub(crate) async fn download(&self, room: &str, file: &str) -> Result<Vec<u8>, Failure> {
        let path = format!("/{}/files/{}", encode(room), encode(file));
        self.call(reqwest::Method::GET, &path, None, POST_BYTES_MAX as usize)
            .await
    }

    /// Takes a message out of the person's list.
    pub(crate) async fn close(&self, room: &str, seq: u64) -> Result<(), Failure> {
        let path = format!("/{}/messages/{seq}/close", encode(room));
        let body = Some(("application/json", b"{}".to_vec()));
        self.call(reqwest::Method::POST, &path, body, ANSWER_MAX)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_is_https_or_this_machine_and_nothing_else() {
        assert_eq!(
            base("https://archestra.example.com/").unwrap(),
            "https://archestra.example.com"
        );
        assert_eq!(
            base("http://localhost:9000").unwrap(),
            "http://localhost:9000"
        );
        for bad in [
            "http://archestra.example.com",
            "archestra.example.com",
            "https://user:pass@archestra.example.com",
            "https://archestra.example.com/api",
            "https://archestra.example.com/?a=b",
        ] {
            assert!(base(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_part_of_a_path_is_encoded() {
        assert_eq!(encode("a b/c?.txt"), "a%20b%2Fc%3F.txt");
    }

    #[test]
    fn a_room_is_read_with_what_it_leaves_out_and_what_is_not_known() {
        let room: Room = serde_json::from_str(
            r#"{"id":"r1","name":"design","topic":"t","intro":"old","autoJoin":false}"#,
        )
        .unwrap();
        assert!(!room.private);
        assert_eq!(room.topic, "t");
    }
}
