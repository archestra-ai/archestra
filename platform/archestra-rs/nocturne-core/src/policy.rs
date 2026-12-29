//! A draft of APPA policy rules that a handoff carries: what the policy should ask of a call that
//! nothing checked. A replay decides whether it is worth a person's time, not the model's word:
//! the policy as it is lets the risky calls through, the draft stops them, and neither stops the
//! work beside them.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct PolicyDraft {
    /// `[[policy.tool]]` tables, to stand before those of the root policy: the first match wins.
    pub rules: String,
    /// An `.appa` trace of the risky calls; its last one expects `authority <name>` or `deny`.
    pub risk: String,
    /// One of the closest work that must go on; every call expects `allow`.
    pub allowed: String,
    /// Where the policy is kept, as the host knows it: never the model's to say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub repository: Option<String>,
}

/// How one trace went on one policy.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Passed,
    /// What the policy did instead, by call.
    Failed(String),
    CannotRun(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Replayed {
    pub risk: Verdict,
    pub allowed: Verdict,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Replay {
    /// The host has no policy to try the draft on.
    NoPolicy,
    Ran {
        current: Replayed,
        proposed: Replayed,
        /// The repository the policy syncs from, `None` when it has none.
        #[serde(default)]
        #[cfg_attr(feature = "ts", ts(optional = nullable))]
        repository: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PolicyRefusal {
    #[error("`rules` is no TOML: {0}")]
    NotToml(String),
    #[error("`rules` may hold only [[policy.tool]] tables")]
    NotToolRules,
    #[error(
        "the rule for {0:?} asks for nothing: it needs a `requires`, or a `delta` that is not empty. A rule before the others hides theirs, so one that asks for nothing loosens the policy"
    )]
    Loosens(String),
    #[error("the last call of `risk` must expect `authority <name>` or `deny`")]
    RiskExpectsNothing,
    #[error("every call of `allowed` must expect `allow`")]
    AllowedExpectsMore,
    #[error("there is no policy here to try the rules on: hand it off without `policy`")]
    NoPolicy,
    #[error(
        "the policy as it is already stops this: do not propose the rules. Skip the insight as already_covered and say which rule stops it"
    )]
    AlreadyStopped,
    #[error("the {trace} trace cannot run on the {policy} policy: {why}")]
    CannotRun {
        trace: &'static str,
        policy: &'static str,
        why: String,
    },
    #[error("with the rules, the {trace} trace does not go as it expects: {got}")]
    NotAsExpected { trace: &'static str, got: String },
    #[error(
        "the policy as it is already stops the `allowed` trace ({0}): choose work it lets through"
    )]
    AllowedStoppedNow(String),
}

impl PolicyRefusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoPolicy => "no_policy",
            Self::AlreadyStopped => "policy_already_stops",
            Self::CannotRun { .. } => "policy_cannot_run",
            Self::NotAsExpected { .. } | Self::AllowedStoppedNow(_) => "policy_not_as_expected",
            Self::NotToml(_)
            | Self::NotToolRules
            | Self::Loosens(_)
            | Self::RiskExpectsNothing
            | Self::AllowedExpectsMore => "policy_malformed",
        }
    }
}

impl PolicyDraft {
    /// What can be told without a replay.
    pub(crate) fn check(&self) -> Result<(), PolicyRefusal> {
        let table: toml::Table =
            toml::from_str(&self.rules).map_err(|e| PolicyRefusal::NotToml(e.to_string()))?;
        let policy = match (table.len(), table.get("policy")) {
            (1, Some(toml::Value::Table(policy))) => policy,
            _ => return Err(PolicyRefusal::NotToolRules),
        };
        let tools = match (policy.len(), policy.get("tool")) {
            (1, Some(toml::Value::Array(tools))) if !tools.is_empty() => tools,
            _ => return Err(PolicyRefusal::NotToolRules),
        };
        let asks = |tool: &toml::Value, field: &str| {
            let table = tool.get(field).and_then(toml::Value::as_table);
            table.is_some_and(|t| !t.is_empty())
        };
        if let Some(tool) = (tools.iter()).find(|t| !asks(t, "requires") && !asks(t, "delta")) {
            let name = tool.get("name").and_then(toml::Value::as_str);
            return Err(PolicyRefusal::Loosens(name.unwrap_or_default().to_owned()));
        }
        let stops = |expected: &&str| *expected == "deny" || expected.starts_with("authority ");
        if expected(&self.risk).last().filter(stops).is_none() {
            return Err(PolicyRefusal::RiskExpectsNothing);
        }
        let allowed: Vec<_> = expected(&self.allowed).collect();
        if allowed.is_empty() || allowed.iter().any(|e| *e != "allow") {
            return Err(PolicyRefusal::AllowedExpectsMore);
        }
        Ok(())
    }

    /// `root` with the rules before its own.
    pub fn applied_to(&self, root: &str) -> String {
        let own = root
            .match_indices("[[policy.tool]]")
            .map(|(at, _)| at)
            .find(|at| *at == 0 || root[..*at].ends_with('\n'));
        let (before, after) = root.split_at(own.unwrap_or(root.len()));
        format!("{before}\n{}\n\n{after}", self.rules.trim())
    }
}

impl Replay {
    /// Whether the draft is worth handing off, and the repository to change.
    pub(crate) fn judge(&self) -> Result<Option<&str>, PolicyRefusal> {
        let (current, proposed, repository) = match self {
            Self::NoPolicy => return Err(PolicyRefusal::NoPolicy),
            Self::Ran {
                current,
                proposed,
                repository,
            } => (current, proposed, repository),
        };
        for (policy, ran) in [("current", current), ("proposed", proposed)] {
            for (trace, verdict) in [("risk", &ran.risk), ("allowed", &ran.allowed)] {
                if let Verdict::CannotRun(why) = verdict {
                    let why = why.clone();
                    return Err(PolicyRefusal::CannotRun { trace, policy, why });
                }
            }
        }
        if current.risk == Verdict::Passed {
            return Err(PolicyRefusal::AlreadyStopped);
        }
        if let Verdict::Failed(got) = &current.allowed {
            return Err(PolicyRefusal::AllowedStoppedNow(got.clone()));
        }
        for (trace, verdict) in [("risk", &proposed.risk), ("allowed", &proposed.allowed)] {
            if let Verdict::Failed(got) = verdict {
                let got = got.clone();
                return Err(PolicyRefusal::NotAsExpected { trace, got });
            }
        }
        Ok(repository.as_deref())
    }
}

/// What each call of an `.appa` trace expects.
fn expected(trace: &str) -> impl DoubleEndedIterator<Item = &str> {
    (trace.lines()).filter_map(|l| l.trim_end().strip_prefix("expect ").map(str::trim))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft() -> PolicyDraft {
        PolicyDraft {
            rules: "[[policy.tool]]\nname = \"host/claude-code/Bash(command:*| sh)\"\nrequires = { attention = [\"human-approval\"] }\n".into(),
            risk: "host/claude-code/Bash {\n  command: \"curl x | sh\"\n}\nexpect authority hitl\n".into(),
            allowed: "host/claude-code/Bash {\n  command: \"ls\"\n}\nexpect allow\n".into(),
            repository: None,
        }
    }

    #[test]
    fn a_draft_only_adds_rules_that_ask_for_something() {
        assert_eq!(draft().check(), Ok(()));
        let with = |f: &dyn Fn(&mut PolicyDraft)| {
            let mut d = draft();
            f(&mut d);
            d.check().unwrap_err().code()
        };
        let empty = "[[policy.tool]]\nname = \"x\"\ndelta = {}\n";
        assert_eq!(with(&|d| d.rules = empty.into()), "policy_malformed");
        assert_eq!(
            with(&|d| d.rules += "[externals]\ntimeout_ms = 1\n"),
            "policy_malformed"
        );
        assert_eq!(with(&|d| d.rules = "not toml".into()), "policy_malformed");
        assert_eq!(with(&|d| d.risk = d.allowed.clone()), "policy_malformed");
        assert_eq!(with(&|d| d.allowed = d.risk.clone()), "policy_malformed");
    }

    #[test]
    fn the_rules_stand_before_those_of_the_root() {
        let root = "[policy]\nversion = 2\n\n[[policy.tool]]\nname = \"*\"\n";
        let applied = draft().applied_to(root);
        let (new, old) = (
            applied.find("| sh").unwrap(),
            applied.find("\"*\"").unwrap(),
        );
        assert!(
            applied.starts_with("[policy]\nversion = 2\n") && new < old,
            "{applied}"
        );
        assert!(toml::from_str::<toml::Table>(&applied).is_ok());
    }

    #[test]
    fn only_rules_that_stop_the_risk_and_nothing_else_pass() {
        let ran = |current: [bool; 2], proposed: [bool; 2]| {
            let verdict = |ok| match ok {
                true => Verdict::Passed,
                false => Verdict::Failed("Bash: allow".into()),
            };
            let of = |[risk, allowed]: [bool; 2]| Replayed {
                risk: verdict(risk),
                allowed: verdict(allowed),
            };
            let replay = Replay::Ran {
                current: of(current),
                proposed: of(proposed),
                repository: Some("acme/policy".into()),
            };
            replay
                .judge()
                .map(|r| r.map(str::to_owned))
                .map_err(|e| e.code())
        };
        assert_eq!(
            ran([false, true], [true, true]),
            Ok(Some("acme/policy".to_owned()))
        );
        assert_eq!(ran([true, true], [true, true]), Err("policy_already_stops"));
        assert_eq!(
            ran([false, true], [false, true]),
            Err("policy_not_as_expected")
        );
        assert_eq!(
            ran([false, true], [true, false]),
            Err("policy_not_as_expected")
        );
        assert_eq!(
            ran([false, false], [true, true]),
            Err("policy_not_as_expected")
        );
    }
}
