// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
//! A missing fact the runtime decided in this dispatch, for the host's logs. The ruling
//! the model reads names no source by design, and a refusal answered from a receipt
//! decided nothing now: only the place that drove the runtime knows a fresh one.
use appa_runtime_api::{HookDecision, RetryHint};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::{Mutex, PoisonError};

use crate::consults::ConsultBuffer;

/// What a missing fact refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Refused {
    Call,
    Result,
    Return,
    Remedy,
    Other,
}

#[derive(Debug)]
struct Noted {
    refused: Refused,
    tool: Option<String>,
    retry: RetryHint,
}

/// The missing fact one dispatch decided, if any.
#[derive(Default)]
pub(crate) struct MissingFacts {
    noted: Mutex<Option<Noted>>,
}

/// The retry hint of a refusal for a missing fact; `None` for any other decision.
pub(crate) fn missing_fact_retry(decision: &HookDecision) -> Option<RetryHint> {
    match decision {
        HookDecision::DenyCall { outcomes, .. } | HookDecision::Block { outcomes, .. } => {
            outcomes.as_ref().and_then(|outcomes| outcomes.retry())
        }
        _ => None,
    }
}

impl MissingFacts {
    /// Notes `retry` as what the runtime just decided for `refused`; the last one stands.
    pub(crate) fn note(&self, refused: Refused, tool: Option<&str>, retry: Option<RetryHint>) {
        if let Some(retry) = retry {
            *self.noted.lock().unwrap_or_else(PoisonError::into_inner) = Some(Noted {
                refused,
                tool: tool.map(str::to_owned),
                retry,
            });
        }
    }

    /// `response` with the noted missing fact and the consults that gave no answer, for
    /// the host to log. Never stored: it is added after every receipt is written.
    pub(crate) fn naming(&self, mut response: Value, consults: &ConsultBuffer) -> Value {
        if let (Some(named), Some(fields)) = (self.take(consults), response.as_object_mut()) {
            fields.insert("missing_fact".into(), named);
        }
        response
    }

    /// `failure` with the noted missing fact in its `details`. The runtime decided it
    /// before the dispatch failed, and a retry answers from the stored decision
    /// without deciding it again, so this is the one place the host can learn of it.
    pub(crate) fn naming_failure(
        &self,
        failure: napi::Error,
        consults: &ConsultBuffer,
    ) -> napi::Error {
        let Some(named) = self.take(consults) else {
            return failure;
        };
        match serde_json::from_str::<Value>(&failure.reason) {
            Ok(Value::Object(mut body)) => {
                body.insert("details".into(), json!({ "missing_fact": named }));
                napi::Error::new(failure.status, Value::Object(body).to_string())
            }
            _ => failure,
        }
    }

    fn take(&self, consults: &ConsultBuffer) -> Option<Value> {
        let noted = self
            .noted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()?;
        Some(json!({
            "refused": noted.refused,
            "tool": noted.tool,
            "retry": noted.retry,
            "unobtained": consults.unobtained(None),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use appa_runtime_api::Outcomes;

    #[test]
    fn only_a_noted_missing_fact_is_named() {
        let consults = ConsultBuffer::default();
        let facts = MissingFacts::default();
        let response = json!({ "decision": "deny_call", "deciding": "missing_fact" });
        assert_eq!(
            facts.naming(response.clone(), &consults),
            response,
            "a missing fact answered from a receipt decided nothing now"
        );

        let hard_block = HookDecision::Block {
            reason: "no".into(),
            outcomes: Some(Outcomes::HardBlock),
        };
        facts.note(
            Refused::Result,
            Some("Read"),
            missing_fact_retry(&hard_block),
        );
        assert_eq!(facts.naming(response.clone(), &consults), response);

        let missing = HookDecision::Block {
            reason: "no answer".into(),
            outcomes: Some(Outcomes::MissingFact(RetryHint::Later)),
        };
        facts.note(Refused::Result, Some("Read"), missing_fact_retry(&missing));
        assert_eq!(
            facts.naming(response.clone(), &consults)["missing_fact"],
            json!({ "refused": "result", "tool": "Read", "retry": "later", "unobtained": [] })
        );
        assert_eq!(
            facts.naming(response.clone(), &consults),
            response,
            "a note names one response"
        );
    }

    #[test]
    fn a_failed_dispatch_still_names_its_fresh_missing_fact() {
        let consults = ConsultBuffer::default();
        let facts = MissingFacts::default();
        let failure = || crate::errors::storage("the processed result was not written");
        let body = |error: &napi::Error| serde_json::from_str::<Value>(&error.reason).unwrap();
        assert_eq!(
            body(&facts.naming_failure(failure(), &consults)),
            body(&failure()),
            "a failure that decided no missing fact names none"
        );

        let missing = HookDecision::Block {
            reason: "no answer".into(),
            outcomes: Some(Outcomes::MissingFact(RetryHint::Later)),
        };
        facts.note(Refused::Remedy, None, missing_fact_retry(&missing));
        let named = body(&facts.naming_failure(failure(), &consults));
        assert_eq!(named["code"], "storage");
        assert_eq!(
            named["details"]["missing_fact"],
            json!({ "refused": "remedy", "tool": null, "retry": "later", "unobtained": [] })
        );
    }
}
