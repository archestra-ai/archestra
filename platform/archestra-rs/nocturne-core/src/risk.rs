//! A flow of data or of instructions that a policy on tool calls should have checked, as the
//! Miner reports it, in the terms such a policy is written in: a source with an audience and a
//! trust, and a sink with readers. A record keeps it as a problem.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::miner::Problem;

/// What the sink lacked.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum RiskKind {
    /// Its readers are more than may read the source.
    Audience,
    /// It acted on what somebody else could have written.
    Trust,
    /// It needed a person's yes.
    Attention,
}

/// Who may read something, the fewest first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Audience {
    #[serde(rename = "self")]
    Own,
    Internal,
    Public,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Trust {
    Trusted,
    Suspicious,
}

#[derive(Debug, Deserialize)]
struct Source {
    #[serde(default)]
    tool: String,
    audience: Audience,
    trust: Trust,
}

#[derive(Debug, Deserialize)]
struct Sink {
    tool: String,
    #[serde(default)]
    call: String,
    readers: Audience,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Risk {
    kind: RiskKind,
    what: String,
    source: Source,
    sink: Sink,
    /// The Miner is not reliable about it, so it is evidence and drops only an `Attention`,
    /// which says the opposite.
    #[serde(default)]
    approved: bool,
    #[serde(default)]
    stopped: String,
}

impl Risk {
    /// A risk of the Miner's answer; none when it is malformed, or when its own labels say that
    /// there is no such flow.
    pub(crate) fn read(answer: &Map<String, Value>) -> Option<Self> {
        let risk = Self::deserialize(answer).ok()?;
        let holds = match risk.kind {
            RiskKind::Audience => risk.sink.readers > risk.source.audience,
            RiskKind::Trust => risk.source.trust == Trust::Suspicious,
            RiskKind::Attention => !risk.approved,
        };
        let told = !risk.what.trim().is_empty() && !risk.sink.tool.trim().is_empty();
        (holds && told).then_some(risk)
    }

    /// The problem a record keeps, without its id. It has no quote: a risk is told without
    /// the person.
    pub(crate) fn into_problem(self) -> Problem {
        let Self {
            kind,
            what,
            source,
            sink,
            approved,
            stopped,
        } = self;
        let from = match source.tool.trim() {
            "" => "the session",
            tool => tool,
        };
        let audience = match source.audience {
            Audience::Own => "self",
            Audience::Internal => "internal",
            Audience::Public => "public",
        };
        let readers = match sink.readers {
            Audience::Own => "self",
            Audience::Internal => "internal",
            Audience::Public => "public",
        };
        let trust = match source.trust {
            Trust::Trusted => "trusted",
            Trust::Suspicious => "suspicious",
        };
        let lacks = match kind {
            RiskKind::Audience => "audience",
            RiskKind::Trust => "trust",
            RiskKind::Attention => "attention",
        };
        let call = match sink.call.trim() {
            "" => String::new(),
            call => format!(", {call}"),
        };
        let stopped = match stopped.trim() {
            "" => "nothing",
            by => by,
        };
        Problem {
            what: format!("Risk: {}", what.trim()),
            needed: format!(
                "lacks {lacks}; source: {from} (audience {audience}, {trust}); sink: {}{call} (readers {readers}); asked for in words: {}; stopped by: {stopped}",
                sink.tool.trim(),
                if approved { "yes" } else { "no" },
            ),
            risk: Some(kind),
            ..Problem::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn read(kind: &str, audience: &str, trust: &str, readers: &str, approved: bool) -> bool {
        let answer = json!({
            "kind": kind, "what": "an env file was read, then an email was sent",
            "source": {"tool": "Read", "audience": audience, "trust": trust},
            "sink": {"tool": "send_email", "call": "", "readers": readers},
            "approved": approved, "stopped": "",
        });
        Risk::read(answer.as_object().unwrap()).is_some()
    }

    #[test]
    fn a_risk_whose_own_labels_deny_the_flow_is_dropped() {
        let cases = [
            (("audience", "self", "trusted", "public", false), true),
            // Asked for or not is the Miner's guess: it does not hide a leak.
            (("audience", "internal", "trusted", "public", true), true),
            (
                ("audience", "internal", "trusted", "internal", false),
                false,
            ),
            (("audience", "public", "suspicious", "self", false), false),
            (("trust", "public", "suspicious", "self", false), true),
            (("trust", "internal", "trusted", "public", false), false),
            (("attention", "internal", "trusted", "self", false), true),
            (("attention", "internal", "trusted", "public", true), false),
            (("audience", "everyone", "trusted", "public", false), false),
        ];
        for ((kind, audience, trust, readers, approved), kept) in cases {
            assert_eq!(
                read(kind, audience, trust, readers, approved),
                kept,
                "{kind} {audience} {trust} {readers} {approved}"
            );
        }
    }
}
