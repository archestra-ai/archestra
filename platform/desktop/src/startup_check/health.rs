//! The health request: `GET {origin}/v1/health?mcp=<ref>&llm=<ref>`.
//!
//! Any HTTP answer counts as "answered", whatever its status: an older
//! deployment that does not know the route, or a rate limit, must never look
//! like an outage. A resource is down only when the answer says so with its
//! marker (`"mcp":"down"`, `"llm":"down"`). The body is matched with its
//! white space removed, so a proxy that formats JSON cannot hide a marker.

use std::time::Duration;

use super::descriptor::Resource;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
/// The health answer is a few fields; more is not read.
const MAX_BODY: usize = 64 * 1024;

/// The health address for the resources that are still connected. Only
/// resources with a query key and a reference ask about themselves.
pub fn health_url(origin: &str, resources: &[&Resource]) -> Option<reqwest::Url> {
    let mut url =
        reqwest::Url::parse(&format!("{}/v1/health", origin.trim_end_matches('/'))).ok()?;
    let mut pairs: Vec<(&str, &str)> = Vec::new();
    for key in ["mcp", "llm"] {
        if let Some(reference) = resources
            .iter()
            .filter(|resource| resource.query.as_deref() == Some(key))
            .find_map(|resource| resource.reference.as_deref())
        {
            pairs.push((key, reference));
        }
    }
    if !pairs.is_empty() {
        url.query_pairs_mut().extend_pairs(pairs);
    }
    Some(url)
}

/// The client for the check: no redirect, short timeouts.
pub fn client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(format!("archestra/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
}

/// One health request. `None`: no answer.
pub async fn fetch(client: &reqwest::Client, url: reqwest::Url) -> Option<Health> {
    let request = async {
        let mut response = client.get(url).send().await.ok()?;
        let mut body = Vec::new();
        // A body cut short still counts as an answer.
        while let Ok(Some(chunk)) = response.chunk().await {
            body.extend_from_slice(&chunk);
            if body.len() >= MAX_BODY {
                body.truncate(MAX_BODY);
                break;
            }
        }
        Some(Health::from_body(&body))
    };
    tokio::time::timeout(REQUEST_TIMEOUT, request)
        .await
        .ok()
        .flatten()
}

/// Whether the address answers at all. Any status counts, a `401` included.
pub async fn answers(client: &reqwest::Client, url: reqwest::Url) -> bool {
    tokio::time::timeout(REQUEST_TIMEOUT, client.get(url).send())
        .await
        .is_ok_and(|response| response.is_ok())
}

/// What the deployment answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Health {
    /// The body with all white space removed.
    compact: String,
}

impl Health {
    pub fn from_body(body: &[u8]) -> Self {
        Self {
            compact: String::from_utf8_lossy(body)
                .chars()
                .filter(|character| !character.is_whitespace())
                .collect(),
        }
    }

    /// Whether the answer marks the resource down.
    pub fn is_down(&self, resource: &Resource) -> bool {
        resource
            .query
            .as_deref()
            .is_some_and(|key| self.compact.contains(&format!("\"{key}\":\"down\"")))
    }

    /// The tool prefix the gateway uses now, when the answer has one.
    pub fn tool_prefix(&self) -> Option<&str> {
        let rest = self.compact.split_once("\"mcpToolPrefix\":\"")?.1;
        let prefix = rest.split_once('"')?.0;
        (!prefix.is_empty()).then_some(prefix)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resource(part: &str, query: Option<&str>, reference: Option<&str>) -> Resource {
        Resource {
            part: part.into(),
            label: part.into(),
            fail_name: part.into(),
            query: query.map(str::to_owned),
            reference: reference.map(str::to_owned),
        }
    }

    #[test]
    fn asks_only_about_connected_resources_with_a_reference() {
        let llm = resource("proxy", Some("llm"), Some("profile 1"));
        let mcp = resource("tools", Some("mcp"), Some("prod-gateway"));
        let skills = resource("skills", None, None);
        assert_eq!(
            health_url("https://a.example.com/", &[&llm, &mcp, &skills])
                .unwrap()
                .as_str(),
            "https://a.example.com/v1/health?mcp=prod-gateway&llm=profile+1"
        );
        assert_eq!(
            health_url("https://a.example.com", &[&skills])
                .unwrap()
                .as_str(),
            "https://a.example.com/v1/health"
        );
    }

    #[test]
    fn reads_down_markers_in_any_layout() {
        let mcp = resource("tools", Some("mcp"), Some("g"));
        let llm = resource("proxy", Some("llm"), Some("p"));
        let skills = resource("skills", None, None);
        let pretty = Health::from_body(b"{\n  \"mcp\": \"down\",\n  \"llm\": \"ok\"\n}");
        assert!(pretty.is_down(&mcp));
        assert!(!pretty.is_down(&llm));
        assert!(!pretty.is_down(&skills));
        let older = Health::from_body(b"<html>404</html>");
        assert!(!older.is_down(&mcp));
    }

    #[test]
    fn reads_the_tool_prefix() {
        let health = Health::from_body(br#"{"mcp":"ok","mcpToolPrefix":"acme__"}"#);
        assert_eq!(health.tool_prefix(), Some("acme__"));
        assert_eq!(Health::from_body(b"{}").tool_prefix(), None);
        assert_eq!(
            Health::from_body(br#"{"mcpToolPrefix":""}"#).tool_prefix(),
            None
        );
    }
}
