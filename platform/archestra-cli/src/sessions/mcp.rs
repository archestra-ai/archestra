//! `archestra sessions mcp`: an MCP server on stdio that lets an agent (for
//! example Claude Code) help the person choose what goes to the Dreamer.
//! The agent reads what the review reads: the projects, the sessions, a
//! search of their messages, a session itself, and the rule files and
//! skills of their folders. It stages a selection ([`super::staged`]).
//!
//! Nothing goes before the person confirms it. `upload` asks them in the
//! agent's app (an MCP elicitation) with a summary of what goes; only their
//! yes there writes the decisions and starts the upload, as
//! `archestra sessions upload` in a process of its own. An app that cannot
//! ask gets an error that names `archestra sessions confirm`, which asks in
//! a terminal.
//!
//! Line-delimited JSON-RPC on stdin and stdout; nothing else goes to
//! stdout. One request at a time: a request that comes while the person is
//! asked waits for the answer.

use std::collections::VecDeque;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::matching::Matcher;
use super::preview::{Look, Preview};
use super::progress::{self, plural, size};
use super::review::Review;
use super::search::terms;
use super::staged::{Choice, Plan, Staged};
use super::store::{SessionState, Store};
use super::{current_context, load_review};

/// The protocol versions the server speaks, the newest first.
const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_NAME: &str = "archestra-sessions";
/// A review this old is read again: sessions grow while the agent works.
const REVIEW_AGE: Duration = Duration::from_secs(15);
const DEFAULT_ROWS: usize = 50;
const MAX_ROWS: usize = 500;
const DEFAULT_CHARS: usize = 20_000;
const MAX_CHARS: usize = 200_000;
/// The sessions and files that the question to the person names.
const SUMMARY_LINES: usize = 15;

const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

const INSTRUCTIONS: &str = "\
Helps the person choose which of their Claude Code sessions, and which rule \
files (CLAUDE.md, AGENTS.md) and skills of their folders, go to the Archestra \
Dreamer, which learns from them.

How to work with the person:
1. The selection starts as the review proposes it: every session not on \
Archestra yet, of the projects not left out before, newest first. Show it \
with preview_upload.
2. To find sessions, search however fits the request. search_sessions finds \
words in the messages. For anything broader (personal information, customer \
data, secrets, a topic), read the sessions yourself: list_sessions gives \
each session's transcript file (path, JSON lines, the subagents in the \
folder of the same name), which you can grep and read with your own tools, \
and read_session shows a session as text. Judge what you find; do not ask \
the person for search terms you can work out yourself.
3. Talk with the person about what you found, and change the selection as \
they decide: stage leaves out or adds sessions, projects, rule files and \
skills; set_selection takes the whole final list of sessions, by id or by \
file path.
4. After every change, show the selection as the tool returns it and wait \
for the person's next request.
5. Call upload only when the person asks in their own words to upload. Do \
not ask whether to upload and do not offer it as a choice. upload asks them \
to confirm once more, in their app, and then uploads in the background; \
upload_status says how it goes.

Also: status, list_projects, list_setup_files, read_setup_file, \
discard_selection.";

/// What a tool that shows the selection tells the agent to do next.
const SHOW_AND_WAIT: &str = "Show this selection to the person as it is now and wait for their next request. Call upload only when they ask to upload.";

/// Starts the upload in a process of its own.
pub(crate) type StartUpload = Box<dyn Fn() -> io::Result<()>>;

/// Runs the server until stdin closes.
pub fn serve() -> io::Result<()> {
    let home = std::env::home_dir()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no home folder"))?;
    let stdin = io::stdin();
    let mut server = Server::new(
        home,
        stdin.lock(),
        io::stdout().lock(),
        Box::new(start_upload),
    );
    server.run()
}

/// `archestra sessions upload` in a process of its own: it outlives the
/// agent's app, and writes its progress where `upload_status` reads it.
fn start_upload() -> io::Result<()> {
    let program = std::env::current_exe()?;
    let arguments: Vec<std::ffi::OsString> = super::UPLOAD_ARGS.iter().map(Into::into).collect();
    crate::bridge::autostart::spawn_detached(&program, &arguments).map(drop)
}

pub(crate) struct Server<R, W> {
    home: PathBuf,
    input: R,
    output: W,
    start_upload: StartUpload,
    /// Requests that came while the server waited for an answer.
    queued: VecDeque<Value>,
    /// The client said it can ask the person (`elicitation`).
    can_ask: bool,
    next_id: u64,
    review: Option<(Instant, Review)>,
}

/// A tool call that did not work: the agent reads why.
struct ToolError(String);

impl<E: std::fmt::Display> From<E> for ToolError {
    fn from(error: E) -> Self {
        Self(error.to_string())
    }
}

type ToolResult = Result<Value, ToolError>;

impl<R: BufRead, W: Write> Server<R, W> {
    pub(crate) fn new(home: PathBuf, input: R, output: W, start_upload: StartUpload) -> Self {
        Self {
            home,
            input,
            output,
            start_upload,
            queued: VecDeque::new(),
            can_ask: false,
            next_id: 1,
            review: None,
        }
    }

    pub(crate) fn run(&mut self) -> io::Result<()> {
        while let Some(message) = self.next_message()? {
            self.handle(message)?;
        }
        Ok(())
    }

    fn next_message(&mut self) -> io::Result<Option<Value>> {
        if let Some(message) = self.queued.pop_front() {
            return Ok(Some(message));
        }
        self.read_message()
    }

    /// The next JSON message on stdin; a line that is no JSON gets a parse
    /// error.
    fn read_message(&mut self) -> io::Result<Option<Value>> {
        loop {
            let mut line = String::new();
            if self.input.read_line(&mut line)? == 0 {
                return Ok(None);
            }
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str(&line) {
                Ok(message) => return Ok(Some(message)),
                Err(error) => self.send(&json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": {"code": -32700, "message": error.to_string()},
                }))?,
            }
        }
    }

    fn send(&mut self, message: &Value) -> io::Result<()> {
        let mut line = serde_json::to_string(message)?;
        line.push('\n');
        self.output.write_all(line.as_bytes())?;
        self.output.flush()
    }

    fn handle(&mut self, message: Value) -> io::Result<()> {
        let id = message.get("id").filter(|id| !id.is_null()).cloned();
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            // An answer that nobody waits for any more.
            return Ok(());
        };
        let Some(id) = id else {
            // Notifications: nothing to answer.
            return Ok(());
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let answer = match method {
            "initialize" => Ok(self.initialize(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({"tools": tools()})),
            "tools/call" => self.call(&params),
            _ => Err((METHOD_NOT_FOUND, format!("unknown method {method}"))),
        };
        let reply = match answer {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err((code, text)) => {
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": text}})
            }
        };
        self.send(&reply)
    }

    fn initialize(&mut self, params: &Value) -> Value {
        self.can_ask = params
            .pointer("/capabilities/elicitation")
            .is_some_and(|value| !value.is_null());
        let asked = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let version = PROTOCOL_VERSIONS
            .iter()
            .find(|known| **known == asked)
            .unwrap_or(&PROTOCOL_VERSIONS[1]);
        json!({
            "protocolVersion": version,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION")},
            "instructions": INSTRUCTIONS,
        })
    }

    fn call(&mut self, params: &Value) -> Result<Value, (i64, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or((INVALID_PARAMS, "tools/call needs a name".to_owned()))?;
        let arguments = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let result = match name {
            "status" => self.status(),
            "list_projects" => self.list_projects(&arguments),
            "list_sessions" => self.list_sessions(&arguments),
            "search_sessions" => self.search_sessions(&arguments),
            "read_session" => self.read_session(&arguments),
            "list_setup_files" => self.list_setup_files(&arguments),
            "read_setup_file" => self.read_setup_file(&arguments),
            "stage" => self.stage(&arguments),
            "set_selection" => self.set_selection(&arguments),
            "discard_selection" => self.discard_selection(),
            "preview_upload" => self.preview_upload(),
            "upload" => self.upload(),
            "upload_status" => self.upload_status(),
            _ => return Err((INVALID_PARAMS, format!("unknown tool {name}"))),
        };
        Ok(match result {
            Ok(Value::String(text)) => tool_text(text, false),
            Ok(value) => json!({
                "content": [{"type": "text", "text": to_text(&value)}],
                "structuredContent": value,
            }),
            Err(ToolError(text)) => tool_text(text, true),
        })
    }

    // What the tools read.

    fn store(&self) -> Result<Store, ToolError> {
        let context = current_context(&self.home)?;
        Ok(Store::of(&self.home, &context))
    }

    /// The review of the sessions, read again when it is old.
    fn review(&mut self) -> Result<&Review, ToolError> {
        let fresh = self
            .review
            .as_ref()
            .is_some_and(|(read, _)| read.elapsed() < REVIEW_AGE);
        if !fresh {
            self.review = Some((Instant::now(), load_review(&self.home)?));
        }
        Ok(&self.review.as_ref().expect("read above").1)
    }

    fn forget_review(&mut self) {
        self.review = None;
    }

    fn status(&mut self) -> ToolResult {
        let context = current_context(&self.home)?;
        let overview = super::overview(&self.home)?;
        let store = Store::of(&self.home, &context);
        let staged = Staged::read(&store);
        let plan = Plan::of(self.review()?, &staged);
        let progress = progress::read(&store);
        Ok(json!({
            "archestra": context.name,
            "address": context.base_url,
            "signedIn": overview.signed_in,
            "sessions": {
                "new": overview.new,
                "changed": overview.changed,
                "waitingForUpload": overview.waiting,
                "uploaded": overview.uploaded,
                "excluded": overview.excluded,
                "older": overview.later,
            },
            "selection": selection_counts(&staged),
            "nextUpload": {"sessions": plan.sessions.len(), "bytes": plan.bytes, "size": size(plan.bytes)},
            "upload": progress.map(|progress| progress.line()),
        }))
    }

    fn list_projects(&mut self, arguments: &Value) -> ToolResult {
        let matcher = Matcher::new(&terms(&text(arguments, "query")));
        let store = self.store()?;
        let staged = Staged::read(&store);
        let review = self.review()?;
        let projects: Vec<Value> = review
            .projects
            .iter()
            .filter(|project| matcher.is_empty() || matches_all(&matcher, &project.name))
            .map(|project| {
                let staged_choice = if staged.include_projects.contains(&project.name) {
                    Some("include")
                } else if staged.exclude_projects.contains(&project.name) {
                    Some("exclude")
                } else {
                    None
                };
                json!({
                    "name": project.name,
                    "kind": if project.is_folder { "folder" } else { "repo" },
                    "notUploaded": project.open.sessions,
                    "notUploadedSize": size(project.open.bytes),
                    "uploaded": project.uploaded,
                    "lastActivity": project.last_activity,
                    "leftOutInLastReview": !project.selected,
                    "staged": staged_choice,
                })
            })
            .collect();
        Ok(json!({"projects": projects}))
    }

    fn list_sessions(&mut self, arguments: &Value) -> ToolResult {
        let filter = Filter::of(arguments)?;
        let (offset, limit) = page(arguments);
        let store = self.store()?;
        let staged = Staged::read(&store);
        let review = self.review()?;
        let rows: Vec<usize> = (0..review.rows.len())
            .filter(|index| filter.keeps(review, *index, &staged))
            .collect();
        let shown: Vec<Value> = rows
            .iter()
            .skip(offset)
            .take(limit)
            .map(|index| session_json(review, *index, &staged))
            .collect();
        Ok(json!({
            "total": rows.len(),
            "offset": offset,
            "sessions": shown,
        }))
    }

    fn search_sessions(&mut self, arguments: &Value) -> ToolResult {
        let query = text(arguments, "query");
        let filter = Filter::of(arguments)?;
        let (offset, limit) = page(arguments);
        let store = self.store()?;
        let staged = Staged::read(&store);
        let review = self.review()?;
        let Some(job) =
            review.search_job_where(&query, |index| filter.keeps(review, index, &staged))
        else {
            return Err(ToolError("The query has no words to search.".to_owned()));
        };
        let mut hits = job
            .run(&AtomicBool::new(false))
            .map(|result| result.hits)
            .unwrap_or_default();
        hits.sort_by_key(|(index, hit)| (hit.rank, *index));
        let shown: Vec<Value> = hits
            .iter()
            .skip(offset)
            .take(limit)
            .map(|(index, hit)| {
                let mut row = session_json(review, *index, &staged);
                if let Some(object) = row.as_object_mut() {
                    object.insert("matchingLines".to_owned(), json!(hit.lines));
                    object.insert("excerpt".to_owned(), json!(hit.excerpt));
                    object.insert(
                        "match".to_owned(),
                        json!(["exact", "prefix", "typo"].get(usize::from(hit.rank))),
                    );
                }
                row
            })
            .collect();
        Ok(json!({
            "query": query.trim(),
            "total": hits.len(),
            "offset": offset,
            "sessions": shown,
            "allIds": hits.iter().map(|(index, _)| review.rows[*index].session_id.clone()).collect::<Vec<_>>(),
        }))
    }

    fn read_session(&mut self, arguments: &Value) -> ToolResult {
        let id = required(arguments, "session_id")?;
        let query = text(arguments, "query");
        let whole = arguments.get("whole").and_then(Value::as_bool) == Some(true);
        let review = self.review()?;
        let index = review
            .row_of(&id)
            .ok_or_else(|| ToolError(unknown_session(&id)))?;
        let preview = review
            .preview_with(index, &query, whole)
            .and_then(|job| job.run(&AtomicBool::new(false)))
            .ok_or_else(|| ToolError("archestra could not read the session.".to_owned()))?;
        let row = &review.rows[index];
        let head = format!(
            "Session {} · {} · {} · {}\n",
            row.session_id,
            row.project,
            row.title,
            row.shown_activity()
        );
        Ok(Value::String(paged(&head, &preview, arguments)))
    }

    fn list_setup_files(&mut self, arguments: &Value) -> ToolResult {
        let ids = strings(arguments, "session_ids");
        let query = text(arguments, "query");
        let matcher = Matcher::new(&terms(&query));
        let store = self.store()?;
        let staged = Staged::read(&store);
        let review = self.review()?;
        let plan = Plan::of(review, &staged);
        let indexes = if ids.is_empty() {
            plan.setup
                .iter()
                .filter_map(|along| review.setup_of_path(&along.path))
                .collect()
        } else {
            let mut rows = Vec::new();
            for id in &ids {
                rows.push(
                    review
                        .row_of(id)
                        .ok_or_else(|| ToolError(unknown_session(id)))?,
                );
            }
            review.setup_of_rows(rows)
        };
        let files: Vec<Value> = indexes
            .into_iter()
            .filter(|index| {
                matcher.is_empty()
                    || review
                        .setup_text(*index)
                        .is_some_and(|text| matches_all(&matcher, text))
            })
            .map(|index| {
                let row = &review.setup[index];
                let goes = plan
                    .setup
                    .iter()
                    .find(|along| along.path == row.path)
                    .map(|along| along.goes);
                json!({
                    "path": row.path,
                    "kind": row.kind_label(),
                    "label": row.label,
                    "size": row.size,
                    "goesWithNextUpload": goes,
                    "leftOutBefore": !row.checked,
                })
            })
            .collect();
        Ok(json!({"files": files}))
    }

    fn read_setup_file(&mut self, arguments: &Value) -> ToolResult {
        let path = required(arguments, "path")?;
        let query = text(arguments, "query");
        let whole = arguments.get("whole").and_then(Value::as_bool) != Some(false);
        let review = self.review()?;
        let text = review
            .setup_of_path(&path)
            .and_then(|index| review.setup_text(index))
            .ok_or_else(|| {
                ToolError(format!(
                    "No rule file or skill of a session folder has the path {path}. See them: list_setup_files."
                ))
            })?;
        let preview = if whole {
            Preview::whole_file(&query, text)
        } else {
            Preview::of_file(&query, text)
        };
        Ok(Value::String(paged(
            &format!("{path}\n"),
            &preview,
            arguments,
        )))
    }

    // The selection.

    fn stage(&mut self, arguments: &Value) -> ToolResult {
        let action = required(arguments, "action")?;
        let choice = match action.as_str() {
            "include" => Some(Choice::Include),
            "exclude" => Some(Choice::Exclude),
            "upload_again" => Some(Choice::Again),
            "unstage" => None,
            other => {
                return Err(ToolError(format!(
                    "action is include, exclude, upload_again or unstage, not {other}"
                )));
            }
        };
        let ids = strings(arguments, "session_ids");
        let projects = strings(arguments, "projects");
        let paths = strings(arguments, "setup_paths");
        if ids.is_empty() && projects.is_empty() && paths.is_empty() {
            return Err(ToolError(
                "Name session_ids, projects or setup_paths to stage.".to_owned(),
            ));
        }
        if choice == Some(Choice::Again) && !paths.is_empty() {
            return Err(ToolError(
                "upload_again is for sessions: a rule file or skill goes when it changed."
                    .to_owned(),
            ));
        }
        self.forget_review();
        let store = self.store()?;
        let mut staged = Staged::read(&store);
        let review = self.review()?;
        let mut unknown = Vec::new();
        let mut sessions = 0;
        for id in &ids {
            if review.row_of(id).is_some() {
                staged.set(id, choice);
                sessions += 1;
            } else {
                unknown.push(id.clone());
            }
        }
        for name in &projects {
            let rows: Vec<usize> = (0..review.rows.len())
                .filter(|index| review.rows[*index].project == *name)
                .collect();
            if rows.is_empty() {
                unknown.push(name.clone());
                continue;
            }
            staged.set_project(
                name,
                match choice {
                    Some(Choice::Include) => Some(true),
                    Some(Choice::Exclude) => Some(false),
                    _ => None,
                },
            );
            for index in rows {
                let row = &review.rows[index];
                let applies = match choice {
                    Some(Choice::Include | Choice::Exclude) => !review.is_uploaded(index),
                    _ => true,
                };
                if applies && row.can_change() {
                    staged.set(&row.session_id, choice);
                    sessions += 1;
                }
            }
        }
        let mut files = 0;
        for path in &paths {
            if review.setup_of_path(path).is_some() {
                staged.set_setup(path, choice.map(|choice| choice == Choice::Include));
                files += 1;
            } else {
                unknown.push(path.clone());
            }
        }
        staged.save(&store)?;
        let plan = Plan::of(review, &staged);
        let not_changed: Vec<String> = plan
            .unchanged
            .iter()
            .filter(|id| ids.contains(id))
            .cloned()
            .collect();
        let mut result = self.selection()?;
        let object = result.as_object_mut().expect("an object");
        object.insert(
            "changed".to_owned(),
            json!({"sessions": sessions, "setupFiles": files, "action": action}),
        );
        if !unknown.is_empty() {
            object.insert("unknown".to_owned(), json!(unknown));
        }
        if !not_changed.is_empty() {
            object.insert(
                "alreadyOnArchestra".to_owned(),
                json!({
                    "ids": not_changed,
                    "note": "Archestra has these as they are, or they upload now: use upload_again to send them again.",
                }),
            );
        }
        Ok(result)
    }

    /// The whole list of sessions that go, by id or by file path.
    fn set_selection(&mut self, arguments: &Value) -> ToolResult {
        let ids = strings(arguments, "session_ids");
        let paths = strings(arguments, "paths");
        let again_ids = strings(arguments, "upload_again_ids");
        let others = text(arguments, "others");
        let exclude_others = match others.as_str() {
            "" | "keep" => false,
            "exclude" => true,
            other => {
                return Err(ToolError(format!("others is keep or exclude, not {other}")));
            }
        };
        self.forget_review();
        let store = self.store()?;
        let home = self.home.clone();
        let review = self.review()?;
        let mut unknown = Vec::new();
        let mut include = std::collections::BTreeSet::new();
        let mut again = std::collections::BTreeSet::new();
        for id in &ids {
            match review.row_of(id) {
                Some(_) => {
                    include.insert(id.clone());
                }
                None => unknown.push(id.clone()),
            }
        }
        for path in &paths {
            match review.row_of_path(&home, path) {
                Some(index) => {
                    include.insert(review.rows[index].session_id.clone());
                }
                None => unknown.push(path.clone()),
            }
        }
        for id in &again_ids {
            match review.row_of(id) {
                Some(_) => {
                    again.insert(id.clone());
                }
                None => unknown.push(id.clone()),
            }
        }
        if include.is_empty() && again.is_empty() && !unknown.is_empty() {
            return Err(ToolError(format!(
                "None of these is a session of this computer: {}. See the sessions and their paths: list_sessions.",
                unknown.join(", ")
            )));
        }
        let mut staged = Staged::read(&store);
        let count = include.len() + again.len();
        staged.set_exact(include, again, exclude_others);
        staged.save(&store)?;
        let mut result = self.selection()?;
        let object = result.as_object_mut().expect("an object");
        object.insert(
            "changed".to_owned(),
            json!({"sessions": count, "action": "set_selection", "others": if exclude_others { "exclude" } else { "keep" }}),
        );
        if !unknown.is_empty() {
            object.insert("unknown".to_owned(), json!(unknown));
        }
        Ok(result)
    }

    fn discard_selection(&mut self) -> ToolResult {
        let store = self.store()?;
        Staged::default().save(&store)?;
        Ok(Value::String(
            "The selection is empty. Nothing that was staged goes.".to_owned(),
        ))
    }

    fn preview_upload(&mut self) -> ToolResult {
        self.forget_review();
        self.selection()
    }

    /// The selection as an upload would send it, for the person to review.
    fn selection(&mut self) -> ToolResult {
        let context = current_context(&self.home)?;
        let store = Store::of(&self.home, &context);
        let staged = Staged::read(&store);
        let plan = Plan::of(self.review()?, &staged);
        let mut value = serde_json::to_value(&plan)?;
        if let Some(object) = value.as_object_mut() {
            object.insert(
                "summary".to_owned(),
                json!(plan.summary(&context.name, SUMMARY_LINES)),
            );
            object.insert("size".to_owned(), json!(size(plan.bytes)));
            object.insert("next".to_owned(), json!(SHOW_AND_WAIT));
        }
        Ok(value)
    }

    // The upload.

    fn upload(&mut self) -> ToolResult {
        let context = current_context(&self.home)?;
        let store = Store::of(&self.home, &context);
        if progress::read(&store).is_some_and(|progress| progress.is_running()) {
            return Err(ToolError(
                "An upload runs already. See how far it is: upload_status.".to_owned(),
            ));
        }
        let staged = Staged::read(&store);
        self.forget_review();
        let plan = Plan::of(self.review()?, &staged);
        if !plan.has_work(&staged) {
            return Ok(Value::String(
                "Nothing waits for the upload and nothing is staged. Stage sessions first: stage."
                    .to_owned(),
            ));
        }
        if !self.can_ask {
            return Err(ToolError(
                "This app cannot ask the person to confirm the upload. Ask them to run `archestra sessions confirm` in a terminal: it shows this selection and uploads it after they confirm.".to_owned(),
            ));
        }
        let summary = plan.summary(&context.name, SUMMARY_LINES);
        let uploads = !plan.sessions.is_empty();
        let title = if uploads {
            "Upload now"
        } else {
            "Keep these choices"
        };
        let answer = self.ask(
            &format!("{summary}\n\nNothing goes before you confirm."),
            title,
        )?;
        if !answer {
            return Ok(Value::String(
                "The person did not confirm. Nothing was uploaded, and the selection stays staged."
                    .to_owned(),
            ));
        }
        super::staged::apply(&store, &plan, &staged)?;
        self.forget_review();
        if !uploads {
            return Ok(Value::String(
                "The person confirmed. Their choices are kept; no session waits for the upload."
                    .to_owned(),
            ));
        }
        (self.start_upload)()
            .map_err(|error| ToolError(format!("The upload did not start: {error}. The person's choice is kept: `archestra sessions upload` uploads it.")))?;
        let mut text = format!(
            "The person confirmed. The upload of {} ({}) to {} started. See how far it is: upload_status.",
            plural(plan.sessions.len(), "session"),
            size(plan.bytes),
            context.name
        );
        if !super::overview(&self.home).is_ok_and(|overview| overview.signed_in) {
            text.push_str(" This computer is not signed in yet: the browser opens for the person to approve the sign-in, and the upload goes on after it.");
        }
        Ok(Value::String(text))
    }

    /// Asks the person in the agent's app: whether they confirm. Requests
    /// that come in the meantime wait.
    fn ask(&mut self, message: &str, title: &str) -> Result<bool, ToolError> {
        let id = format!("{SERVER_NAME}-{}", self.next_id);
        self.next_id += 1;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "elicitation/create",
            "params": {
                "message": message,
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "confirm": {
                            "type": "boolean",
                            "title": title,
                            "description": "Check to confirm.",
                            "default": false,
                        },
                    },
                    "required": ["confirm"],
                },
            },
        }))?;
        loop {
            let Some(message) = self.read_message()? else {
                return Err(ToolError(
                    "The app closed before the person answered.".to_owned(),
                ));
            };
            if message.get("method").is_some() {
                self.queued.push_back(message);
                continue;
            }
            if message.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(ToolError(format!(
                    "The app could not ask the person: {}. Ask them to run `archestra sessions confirm` in a terminal.",
                    error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("an error")
                )));
            }
            let result = message.get("result").cloned().unwrap_or(Value::Null);
            return Ok(
                result.get("action").and_then(Value::as_str) == Some("accept")
                    && result.pointer("/content/confirm").and_then(Value::as_bool) == Some(true),
            );
        }
    }

    fn upload_status(&mut self) -> ToolResult {
        let store = self.store()?;
        let Some(progress) = progress::read(&store) else {
            return Ok(Value::String("No upload ran yet.".to_owned()));
        };
        let mut value = serde_json::to_value(&progress)?;
        if let Some(object) = value.as_object_mut() {
            object.insert("running".to_owned(), json!(progress.is_running()));
            object.insert("line".to_owned(), json!(progress.line()));
        }
        Ok(value)
    }
}

/// Which sessions a list or a search covers.
struct Filter {
    projects: Vec<String>,
    states: Vec<String>,
    since: String,
    until: String,
    title: Matcher,
    staged: Option<bool>,
}

const STATES: [&str; 7] = [
    "new",
    "changed",
    "waiting",
    "uploading",
    "uploaded",
    "excluded",
    "older",
];

impl Filter {
    fn of(arguments: &Value) -> Result<Self, ToolError> {
        let states = strings(arguments, "states");
        if let Some(wrong) = states
            .iter()
            .find(|state| !STATES.contains(&state.as_str()))
        {
            return Err(ToolError(format!(
                "{wrong} is no state; the states are {}",
                STATES.join(", ")
            )));
        }
        Ok(Self {
            projects: strings(arguments, "projects"),
            states,
            since: text(arguments, "since"),
            until: text(arguments, "until"),
            title: Matcher::new(&terms(&text(arguments, "title"))),
            staged: arguments.get("staged").and_then(Value::as_bool),
        })
    }

    fn keeps(&self, review: &Review, index: usize, staged: &Staged) -> bool {
        let row = &review.rows[index];
        let activity = row.last_activity.as_deref().unwrap_or_default();
        (self.projects.is_empty() || self.projects.contains(&row.project))
            && (self.states.is_empty() || self.states.iter().any(|state| state == state_word(row.state)))
            && (self.since.is_empty() || activity >= self.since.as_str())
            // A day as the end takes the whole day.
            && (self.until.is_empty() || activity <= self.until.as_str() || activity.starts_with(self.until.as_str()))
            && (self.title.is_empty() || matches_all(&self.title, &row.title))
            && self
                .staged
                .is_none_or(|wanted| staged.choice(&row.session_id).is_some() == wanted)
    }
}

fn state_word(state: SessionState) -> &'static str {
    match state {
        SessionState::New => "new",
        SessionState::Changed => "changed",
        SessionState::Waiting => "waiting",
        SessionState::Uploading => "uploading",
        SessionState::Uploaded => "uploaded",
        SessionState::Excluded => "excluded",
        SessionState::Later => "older",
    }
}

fn session_json(review: &Review, index: usize, staged: &Staged) -> Value {
    let row = &review.rows[index];
    json!({
        "id": row.session_id,
        "project": row.project,
        "title": row.title,
        "lastActivity": row.last_activity,
        "size": size(row.size),
        "bytes": row.size,
        "state": state_word(row.state),
        "staged": staged.choice(&row.session_id).map(Choice::word),
        "path": review.paths_of(index).first().map(|path| path.to_string_lossy()),
        "files": review.paths_of(index).len(),
    })
}

fn selection_counts(staged: &Staged) -> Value {
    json!({
        "include": staged.include.len(),
        "uploadAgain": staged.again.len(),
        "exclude": staged.exclude.len(),
        "includeProjects": staged.include_projects,
        "excludeProjects": staged.exclude_projects,
        "includeSetup": staged.include_setup.len(),
        "excludeSetup": staged.exclude_setup.len(),
        "wholeList": staged.only,
    })
}

/// Every term of the search is somewhere in `text`.
fn matches_all(matcher: &Matcher, text: &str) -> bool {
    let mut has = vec![false; matcher.len()];
    for found in matcher.matches(text) {
        has[found.term] = true;
    }
    has.iter().all(|has| *has)
}

/// A preview as text, a part of it: the words of the search as `**word**`.
fn paged(head: &str, preview: &Preview, arguments: &Value) -> String {
    let body: String = preview
        .parts()
        .into_iter()
        .map(|(text, look)| match look {
            Look::Mark => format!("**{text}**"),
            _ => text,
        })
        .collect();
    let offset = number(arguments, "offset").unwrap_or(0);
    let limit = number(arguments, "max_chars")
        .unwrap_or(DEFAULT_CHARS)
        .clamp(1, MAX_CHARS);
    let total = body.chars().count();
    let part: String = body.chars().skip(offset).take(limit).collect();
    let mut text = format!("{head}{part}");
    if offset + limit < total {
        text.push_str(&format!(
            "\n[{} of {} characters shown. Read on with offset {}.]",
            offset + limit,
            total,
            offset + limit
        ));
    }
    text
}

fn page(arguments: &Value) -> (usize, usize) {
    (
        number(arguments, "offset").unwrap_or(0),
        number(arguments, "limit")
            .unwrap_or(DEFAULT_ROWS)
            .clamp(1, MAX_ROWS),
    )
}

fn number(arguments: &Value, name: &str) -> Option<usize> {
    arguments
        .get(name)
        .and_then(Value::as_u64)
        .and_then(|number| usize::try_from(number).ok())
}

fn text(arguments: &Value, name: &str) -> String {
    arguments
        .get(name)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn required(arguments: &Value, name: &str) -> Result<String, ToolError> {
    match text(arguments, name) {
        text if text.trim().is_empty() => Err(ToolError(format!("{name} is required"))),
        text => Ok(text.trim().to_owned()),
    }
}

fn strings(arguments: &Value, name: &str) -> Vec<String> {
    match arguments.get(name) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        Some(Value::String(one)) if !one.is_empty() => vec![one.clone()],
        _ => Vec::new(),
    }
}

fn unknown_session(id: &str) -> String {
    format!("This computer has no session {id}. See the sessions: list_sessions.")
}

fn tool_text(text: String, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": is_error})
}

fn to_text(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

fn tools() -> Vec<Value> {
    let filter_properties = || {
        json!({
            "projects": {"type": "array", "items": {"type": "string"}, "description": "Only sessions of these projects (names as list_projects gives them)."},
            "states": {"type": "array", "items": {"type": "string", "enum": STATES}, "description": "Only sessions in these states. new: never reviewed; changed: changed since its upload or approval; waiting: approved, not uploaded yet; uploaded: on Archestra as it is; excluded: left out; older: older than the last review proposed."},
            "since": {"type": "string", "description": "Only sessions active at or after this time: a date (2026-12-01) or an RFC 3339 time in UTC."},
            "until": {"type": "string", "description": "Only sessions active at or before this time or day."},
            "title": {"type": "string", "description": "Only sessions whose title has these words."},
            "staged": {"type": "boolean", "description": "Only sessions in the selection (true), or not in it (false)."},
            "offset": {"type": "integer", "minimum": 0},
            "limit": {"type": "integer", "minimum": 1, "maximum": MAX_ROWS},
        })
    };
    let read_only = json!({"readOnlyHint": true, "openWorldHint": false});
    let mut search = filter_properties();
    search["query"] = json!({"type": "string", "description": "Words to find in the person's messages and Claude's answers: whole words, their starts, and a typo or two. Words in quotes are a phrase."});
    vec![
        tool(
            "status",
            "Where the sessions of this computer stand for the Dreamer of the current Archestra: how many are new, waiting, uploaded and left out, the selection, and the last upload.",
            json!({}),
            &[],
            read_only.clone(),
        ),
        tool(
            "list_projects",
            "The projects of the sessions: each git repo, or each folder that is no repo, with how many sessions are not uploaded yet, the newest first.",
            json!({"query": {"type": "string", "description": "Only projects whose name has these words."}}),
            &[],
            read_only.clone(),
        ),
        tool(
            "list_sessions",
            "The Claude Code sessions of this computer, the newest first: id, project, title, last activity, size, state, what the selection does with it, and the path of its transcript file (JSON lines; its subagents are in the folder of the same name without .jsonl), to search and read with your own tools.",
            filter_properties(),
            &[],
            read_only.clone(),
        ),
        tool(
            "search_sessions",
            "Searches the messages of the sessions (what the person typed and Claude answered; not tool calls). Best matches first, with an excerpt. Use it to find private or sensitive sessions to exclude, or sessions about a topic to include. allIds has every session found.",
            search,
            &["query"],
            read_only.clone(),
        ),
        tool(
            "read_session",
            "Reads a session: with a query, the places with its words (marked as **word**); else its start. whole reads every message in order. Long text comes in parts: offset and max_chars.",
            json!({
                "session_id": {"type": "string"},
                "query": {"type": "string"},
                "whole": {"type": "boolean"},
                "offset": {"type": "integer", "minimum": 0},
                "max_chars": {"type": "integer", "minimum": 1, "maximum": MAX_CHARS},
            }),
            &["session_id"],
            read_only.clone(),
        ),
        tool(
            "list_setup_files",
            "The rule files (CLAUDE.md, AGENTS.md, CLAUDE.local.md) and skills that go along with the sessions: by default those of the next upload, or those of the folders of session_ids. With a query, those whose text has its words.",
            json!({
                "session_ids": {"type": "array", "items": {"type": "string"}},
                "query": {"type": "string"},
            }),
            &[],
            read_only.clone(),
        ),
        tool(
            "read_setup_file",
            "Reads a rule file or skill by its path from list_setup_files, whole by default, the words of the query marked as **word**.",
            json!({
                "path": {"type": "string"},
                "query": {"type": "string"},
                "whole": {"type": "boolean"},
                "offset": {"type": "integer", "minimum": 0},
                "max_chars": {"type": "integer", "minimum": 1, "maximum": MAX_CHARS},
            }),
            &["path"],
            read_only.clone(),
        ),
        tool(
            "stage",
            "Changes the selection and returns it as it is now, to show the person; then wait for their next request. The selection starts with every session the review proposes. include: upload these sessions; exclude: leave them out, now and later; upload_again: send sessions Archestra has again; unstage: take them out of the selection. projects applies the action to every session of those projects that is not uploaded (and include or exclude the project in later reviews). setup_paths includes or excludes rule files and skills.",
            json!({
                "action": {"type": "string", "enum": ["include", "exclude", "upload_again", "unstage"]},
                "session_ids": {"type": "array", "items": {"type": "string"}},
                "projects": {"type": "array", "items": {"type": "string"}},
                "setup_paths": {"type": "array", "items": {"type": "string"}},
            }),
            &["action"],
            json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}),
        ),
        tool(
            "set_selection",
            "Sets the whole list of sessions that go, after you and the person settled it: by session id, or by the path of a session's transcript file (or its folder). Only these go. The sessions not in the list are kept for later (others: keep, the default) or left out for good (others: exclude). Returns the selection to show the person; then wait. upload_again_ids sends sessions Archestra has again.",
            json!({
                "session_ids": {"type": "array", "items": {"type": "string"}},
                "paths": {"type": "array", "items": {"type": "string"}, "description": "Transcript files (~/.claude/projects/<folder>/<id>.jsonl) or their folders; ~ is the home folder."},
                "upload_again_ids": {"type": "array", "items": {"type": "string"}},
                "others": {"type": "string", "enum": ["keep", "exclude"]},
            }),
            &[],
            json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}),
        ),
        tool(
            "discard_selection",
            "Empties the selection. What was approved before stays.",
            json!({}),
            &[],
            json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}),
        ),
        tool(
            "preview_upload",
            "The selection as it is now, for the person to review: the sessions that go, by project, their size, the sessions left out, and the rule files and skills that go along. Show it and wait.",
            json!({}),
            &[],
            read_only.clone(),
        ),
        tool(
            "upload",
            "Only when the person has asked to upload in their own words: asks them to confirm the selection once more, with a summary of what goes, and then uploads it to the Dreamer in the background. Never call it to offer an upload or after a change of the selection.",
            json!({}),
            &[],
            json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true}),
        ),
        tool(
            "upload_status",
            "How far the upload that runs is, or how the last one ended.",
            json!({}),
            &[],
            read_only,
        ),
    ]
}

fn tool(
    name: &str,
    description: &str,
    properties: Value,
    required: &[&str],
    annotations: Value,
) -> Value {
    let mut schema = Map::new();
    schema.insert("type".to_owned(), json!("object"));
    schema.insert("properties".to_owned(), properties);
    if !required.is_empty() {
        schema.insert("required".to_owned(), json!(required));
    }
    schema.insert("additionalProperties".to_owned(), json!(false));
    json!({
        "name": name,
        "description": description,
        "inputSchema": schema,
        "annotations": annotations,
    })
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
