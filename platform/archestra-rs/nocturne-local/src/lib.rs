//! `nocturne-local`: the Nocturne's pipeline over local inputs, with no database and no cluster.
//! Claude Code session files and read-only repo checkouts in; a JSON report and a Markdown
//! diff of the top proposals out. The same `nocturne_core` steps and the same curator agent
//! the backend runs; the agent is not sandboxed (D36) and spend is not capped (D38).

pub mod artifacts;
pub mod decision;
pub mod diagnose;
#[cfg(feature = "fake-model")]
pub mod fake;
pub mod feedback;
pub mod host;
pub mod html;
pub mod job;
pub mod llm;
pub mod local;
pub mod pipeline;
pub mod report;
pub mod score;
pub mod store;
pub mod subscription;
pub mod triage;
pub mod writer;
