//! Pure run protocol. The outstanding command is the state. Hosts keep large
//! payloads (sessions, lane checkpoints, checkouts and receipts) behind ids.
//! A parallel command settles only after every id has reported and its writes
//! have finished. Cancellation and lease loss discard this attempt entirely.
//! Resume feeds a verified persisted checkpoint into the same transitions.

use crate::pipeline::{
    CuratorNotice, GROUPER_CONCURRENCY, MINER_CONCURRENCY, ScopeStatus, finish_curation,
};
use serde::{Deserialize, Serialize};

pub const AGENT_TURNS: usize = 200;
pub const AGENT_TIMEOUT_SECS: u64 = 2400;

#[derive(Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RunLimits {
    pub agent_turns: usize,
    pub timeout_secs: u64,
    pub landed: usize,
    pub rejected: usize,
    pub window_days: u32,
}
impl Default for RunLimits {
    fn default() -> Self {
        Self {
            agent_turns: AGENT_TURNS,
            timeout_secs: AGENT_TIMEOUT_SECS,
            landed: crate::feedback::LANDED_MAX,
            rejected: crate::feedback::REJECTED_MAX,
            window_days: crate::corpus::Window::default().days,
        }
    }
}
pub const SCOPE_CONCURRENCY: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Work {
    pub ids: Vec<String>,
    pub limit: usize,
}

impl Work {
    fn new(ids: Vec<String>, limit: usize) -> Self {
        Self { ids, limit }
    }
    fn settled(&self, mut completed: Vec<String>) -> Result<(), &'static str> {
        if self.ids == completed {
            return Ok(());
        }
        let mut expected = self.ids.iter().collect::<Vec<_>>();
        expected.sort_unstable();
        completed.sort_unstable();
        if expected.into_iter().eq(completed.iter()) {
            Ok(())
        } else {
            Err("incomplete or unexpected run results")
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RunCommand {
    Open,
    PollBatch,
    Mine { work: Work },
    Prepare,
    Group { work: Work },
    Consolidate { work: Work },
    SaveInsights,
    PlanScopes,
    Curate { work: Work },
    Score { notice: Option<String> },
    Publish { notice: Option<String> },
    Failed { message: String },
    Done { notice: Option<String> },
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RunEvent {
    BatchReady,
    Sessions {
        ids: Vec<String>,
    },
    Mined {
        completed: Vec<String>,
    },
    Lanes {
        ids: Vec<String>,
    },
    Grouped {
        completed: Vec<String>,
        calls: Vec<String>,
    },
    Consolidated {
        completed: Vec<String>,
    },
    Insights {
        count: usize,
    },
    Scopes {
        pending: Vec<String>,
    },
    Curated {
        completed: Vec<String>,
        outcomes: Vec<ScopeStatus>,
    },
    Scored,
    Published,
}

impl RunCommand {
    pub fn advance(self, event: RunEvent) -> Result<Self, &'static str> {
        use RunCommand::*;
        use RunEvent::*;
        Ok(match (self, event) {
            (Open, BatchReady) => PollBatch,
            (Open | PollBatch, Sessions { ids }) => Mine {
                work: Work::new(ids, MINER_CONCURRENCY),
            },
            (Mine { work }, Mined { completed }) => {
                work.settled(completed)?;
                Prepare
            }
            (Open | Prepare, Lanes { mut ids }) => {
                ids.sort();
                Group {
                    work: Work::new(ids, GROUPER_CONCURRENCY),
                }
            }
            (Group { work }, Grouped { completed, calls }) => {
                work.settled(completed)?;
                if calls.is_empty() {
                    SaveInsights
                } else {
                    Consolidate {
                        work: Work::new(calls, GROUPER_CONCURRENCY),
                    }
                }
            }
            (Consolidate { work }, Consolidated { completed }) => {
                work.settled(completed)?;
                SaveInsights
            }
            (Open | SaveInsights, Insights { count }) => {
                if count == 0 {
                    Score { notice: None }
                } else {
                    PlanScopes
                }
            }
            (PlanScopes, Scopes { pending }) => Curate {
                work: Work::new(pending, SCOPE_CONCURRENCY),
            },
            (
                Curate { work },
                Curated {
                    completed,
                    outcomes,
                },
            ) => {
                work.settled(completed)?;
                match finish_curation(&outcomes) {
                    CuratorNotice::None => Score { notice: None },
                    CuratorNotice::Some(message) => Score {
                        notice: Some(message),
                    },
                    CuratorNotice::Failed(message) => Failed { message },
                }
            }
            (Score { notice }, Scored) => Publish { notice },
            (Publish { notice }, Published) => Done { notice },
            _ => return Err("event does not match outstanding Nocturne command"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use RunEvent::*;

    #[test]
    fn no_lane_can_be_lost_or_counted_twice_even_after_resume() {
        let lanes = || Lanes {
            ids: vec!["b".into(), "a".into()],
        };
        let resumed = RunCommand::Open.advance(lanes()).unwrap();
        assert_eq!(resumed, RunCommand::Prepare.advance(lanes()).unwrap());
        for completed in [vec!["a".into()], vec!["a".into(), "a".into()]] {
            assert!(
                resumed
                    .clone()
                    .advance(Grouped {
                        completed,
                        calls: vec![]
                    })
                    .is_err()
            );
        }
        let saved = resumed
            .advance(Grouped {
                completed: vec!["b".into(), "a".into()],
                calls: vec![],
            })
            .unwrap();
        assert_eq!(saved, RunCommand::SaveInsights);
        assert!(saved.clone().advance(Published).is_err());
        assert_eq!(
            saved.advance(Insights { count: 1 }).unwrap(),
            RunCommand::PlanScopes
        );
    }

    #[test]
    fn resumed_curator_does_not_repeat_mining_or_grouping() {
        let state = RunCommand::Open
            .advance(Insights { count: 1 })
            .unwrap()
            .advance(Scopes {
                pending: vec!["p".into()],
            })
            .unwrap();
        let event = |outcomes| Curated {
            completed: vec!["p".into()],
            outcomes,
        };
        let failed = || ScopeStatus::Failed {
            reason: "timeout".into(),
            personal: true,
        };
        assert!(matches!(
            state.clone().advance(event(vec![failed()])).unwrap(),
            RunCommand::Failed { .. }
        ));
        let state = state
            .advance(event(vec![ScopeStatus::Done, failed()]))
            .unwrap();
        assert!(matches!(
            state.advance(Scored).unwrap(),
            RunCommand::Publish { notice: Some(_) }
        ));
    }
}
