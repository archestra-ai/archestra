//! An earlier setup of Archestra that no receipt keeps any more: what a
//! setup with no grant, a receipt that is gone, or an older program left
//! in an app's files. A connect takes it over as the setup's own, so that a
//! disconnect (or a part turned off) takes it out, rather than putting it
//! back as the person's.
//!
//! Only what names the setup counts on its own: a value with an address
//! of the deployment in it (the origin of any web address the plan
//! writes), or one that starts with a prefix of Archestra's keys (those
//! the plan's own removals name). Where a part has such a value, the other
//! values of that part that are exactly what the plan writes are the
//! setup's too (`CLAUDE_CODE_GATEWAY_HINT_HEADERS = "1"`, the gateway's
//! permission rules, the plugins of the marketplace).

use serde_json::Value;

use super::plan::{Action, Part, Plan};

/// Parts that come and go together: the skills and the plugins share the
/// marketplace they are installed from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Group {
    Proxy,
    Tools,
    Marketplace,
}

impl Group {
    /// The group of a part. None: the launch check, or the app as a
    /// whole, which no person chooses.
    pub(crate) fn of(part: Option<Part>) -> Option<Self> {
        match part? {
            Part::Proxy => Some(Self::Proxy),
            Part::Tools => Some(Self::Tools),
            Part::Skills | Part::Plugins => Some(Self::Marketplace),
            Part::Launch => None,
        }
    }
}

/// What names a setup, and the groups where a run found an earlier one.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Earlier {
    /// The origins (`https://host:port`) of the web addresses of the plan.
    addresses: Vec<String>,
    /// The prefixes of Archestra's keys.
    prefixes: Vec<String>,
    /// The groups with a value of an earlier setup in place.
    found: Vec<Group>,
}

impl Earlier {
    /// What names the setup of `plan` (its steps and the ones it set aside).
    pub(crate) fn of(plan: &Plan) -> Self {
        let mut earlier = Self::default();
        earlier.add_address(&plan.base_url);
        for step in plan.all_steps() {
            if let Action::JsonRemove(remove) | Action::TomlRemove(remove) = &step.action
                && remove.owned
            {
                for prefix in remove
                    .when
                    .iter()
                    .filter_map(|when| when.string_starts_with.as_ref())
                    .flatten()
                {
                    if !prefix.is_empty() && !earlier.prefixes.contains(prefix) {
                        earlier.prefixes.push(prefix.clone());
                    }
                }
                continue;
            }
            // Every web address that the step writes or runs with.
            if let Ok(value) = serde_json::to_value(&step.action) {
                for text in strings(&value) {
                    for word in words(text) {
                        earlier.add_address(word);
                    }
                }
            }
        }
        earlier
    }

    /// The origins of the web addresses of the plan.
    pub(crate) fn origins(&self) -> Vec<String> {
        self.addresses.clone()
    }

    fn add_address(&mut self, text: &str) {
        if let Some(origin) = origin_of(text)
            && !self.addresses.contains(&origin)
        {
            self.addresses.push(origin);
        }
    }

    /// `value`, or a text in it, names the setup.
    pub(crate) fn names_setup(&self, value: &Value) -> bool {
        strings(value).into_iter().any(|text| {
            self.prefixes.iter().any(|prefix| text.starts_with(prefix))
                || words(text).any(|word| {
                    origin_of(word).is_some_and(|origin| self.addresses.contains(&origin))
                })
        })
    }

    pub(crate) fn set_found(&mut self, group: Group) {
        if !self.found.contains(&group) {
            self.found.push(group);
        }
    }

    /// An earlier setup of the group of `part` is in place.
    pub(crate) fn found(&self, part: Option<Part>) -> bool {
        Group::of(part).is_some_and(|group| self.found.contains(&group))
    }

    /// `current`, in the place where a step of `part` writes `written`, is
    /// an earlier setup's: it names the setup, or it is what the step
    /// writes in a group with an earlier setup in place.
    pub(crate) fn owns(&self, part: Option<Part>, current: &Value, written: bool) -> bool {
        Group::of(part).is_some() && (self.names_setup(current) || (written && self.found(part)))
    }
}

/// Every text in a JSON value.
fn strings(value: &Value) -> Vec<&str> {
    let mut out = Vec::new();
    let mut stack = vec![value];
    while let Some(value) = stack.pop() {
        match value {
            Value::String(text) => out.push(text.as_str()),
            Value::Array(items) => stack.extend(items),
            Value::Object(entries) => stack.extend(entries.values()),
            _ => {}
        }
    }
    out
}

/// The words of a text, as a shell line splits them (well enough for a
/// web address in a command line).
fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c.is_whitespace() || c == '"' || c == '\'')
        .filter(|word| !word.is_empty())
}

/// The origin of a web address, without a user, a password or a path.
fn origin_of(text: &str) -> Option<String> {
    let url = reqwest::Url::parse(text).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.has_host())
        .then(|| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn plan() -> Plan {
        Plan::from_value(json!({
            "format": 1, "clientId": "claude-code", "setupId": "s", "revision": 1,
            "baseUrl": "https://a.example", "deploymentId": "d", "needsGit": false,
            "steps": [
                {"id": "key", "type": "jsonRemove", "part": "proxy", "owned": true,
                 "file": {"base": "claudeConfigDir", "rel": "settings.json"}, "at": ["env", "K"],
                 "when": {"stringStartsWith": ["arch_"]}},
                {"id": "url", "type": "jsonSet", "part": "proxy",
                 "file": {"base": "claudeConfigDir", "rel": "settings.json"}, "at": ["env", "U"],
                 "value": "https://proxy.a.example:8443/v1/anthropic/p"}
            ],
            "ending": {"parts": [], "signIn": null, "launch": ["claude"], "notes": []},
            "revokeToken": "t"
        }))
        .expect("plan")
    }

    #[test]
    fn what_names_the_setup() {
        let earlier = Earlier::of(&plan());
        for named in [
            json!("https://a.example/v1/mcp/old"),
            json!("https://proxy.a.example:8443/v1/anthropic/other"),
            json!({"type": "http", "url": "https://a.example/v1/mcp/g"}),
            json!("/home/me/.archestra/bin/archestra token --url https://a.example --for llm"),
            json!("https://user:secret@a.example/skills/repo.git"),
            json!("arch_old_key"),
        ] {
            assert!(earlier.names_setup(&named), "{named}");
        }
        for other in [
            json!("https://a.example.org/v1"),
            json!("https://llm.internal.example"),
            json!("sk-ant-user"),
            json!("1"),
            json!({"command": "notes-server"}),
        ] {
            assert!(!earlier.names_setup(&other), "{other}");
        }
    }

    #[test]
    fn a_plain_value_is_the_setups_only_where_its_group_has_an_earlier_setup() {
        let mut earlier = Earlier::of(&plan());
        assert!(!earlier.owns(Some(Part::Proxy), &json!("1"), true));
        earlier.set_found(Group::Proxy);
        assert!(earlier.owns(Some(Part::Proxy), &json!("1"), true));
        assert!(!earlier.owns(Some(Part::Proxy), &json!("2"), false));
        assert!(!earlier.owns(Some(Part::Tools), &json!("1"), true));
        assert!(!earlier.owns(Some(Part::Launch), &json!("https://a.example"), false));
        earlier.set_found(Group::Marketplace);
        assert!(earlier.found(Some(Part::Skills)) && earlier.found(Some(Part::Plugins)));
    }
}
