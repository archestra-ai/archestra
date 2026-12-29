//! The privacy prompt: what Claude reads before an upload, and how it
//! leaves the private sessions out. One text for "Filter out…" in the tray
//! icon, `archestra sessions filter` and the periodic upload; only its end
//! differs. Claude reads the sessions through this program and their
//! transcripts, marks the private ones with `leave-out`, and in a filter
//! that the person watches, asks them before it uploads the rest.
//!
//! What counts as private is the person's to change: the list in
//! `~/.archestra/privacy.md` ([`file`]), which "Edit privacy prompt…"
//! opens. The steps around it stay here, so that they always name the
//! commands of this program. With no file, the default list goes.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The list of what is private, as the program writes it the first time.
/// The lines that start with `#` are for the person; Claude does not get
/// them.
pub const DEFAULT_LIST: &str = "\
# What stays private
#
# Before an upload of your Claude Code sessions, Claude leaves out each
# session that holds anything this list names. Change it as you like; the
# next check uses it. Lines that start with # are notes for you, and Claude
# does not get them. Delete this file to get the default list back.

- data of customers or partners: who they are with deal terms or contracts, or their own data;
- personal life: health, money, family, relationships;
- HR and hiring: reviews, salaries, candidates;
- other people's private messages: emails, chats or DMs pasted in;
- legal matters.

When you are not sure, leave it out.
";

/// `~/.archestra/privacy.md`.
pub fn file(home: &Path) -> PathBuf {
    crate::layout::archestra_dir(home).join("privacy.md")
}

/// The file of the list, written with the default list when it is not
/// there: what "Edit privacy prompt…" opens.
pub fn file_to_edit(home: &Path) -> io::Result<PathBuf> {
    let path = file(home);
    if !path.exists() {
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder)?;
        }
        fs::write(&path, DEFAULT_LIST)?;
    }
    Ok(path)
}

/// For `archestra uninstall`: removes the file while it has the default
/// list, as the program wrote it. One that the person changed is theirs.
pub fn remove_default(home: &Path) {
    let path = file(home);
    if fs::read_to_string(&path).is_ok_and(|text| text == DEFAULT_LIST) {
        let _ = fs::remove_file(path);
    }
}

/// The list as Claude gets it: the person's file, else the default, with
/// no notes and no empty lines.
pub fn list(home: &Path) -> String {
    let text = fs::read_to_string(file(home)).unwrap_or_default();
    let lines = |text: &str| -> Vec<String> {
        text.lines()
            .map(str::trim_end)
            .filter(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
            .map(str::to_owned)
            .collect()
    };
    let mut kept = lines(&text);
    if kept.is_empty() {
        kept = lines(DEFAULT_LIST);
    }
    kept.join("\n")
}

/// Who runs the prompt, which decides its end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Run {
    /// The person watches Claude in a terminal: it asks them, then uploads
    /// the rest.
    Filter,
    /// The periodic upload, with no one watching: Claude only leaves
    /// sessions out, and this program uploads the rest after it, or asks.
    Periodic,
}

/// The prompt. `program` is the command that runs this program, as Claude
/// types it; `private` is the list of what is private ([`list`]).
pub fn prompt(program: &str, run: Run, private: &str) -> String {
    let private: String = private.lines().map(|line| format!("   {line}\n")).collect();
    let list = match run {
        Run::Filter => format!("{program} sessions list --new"),
        Run::Periodic => format!("{program} sessions list --new --unreviewed"),
    };
    let end = match run {
        Run::Filter => format!(
            "5. Tell me what you found: how many sessions can go, and each one you left out with its reason. Then ask me whether to upload them, and stop until I answer.\n\
             6. Only when I say yes, upload them: `{program} sessions upload --now`. When I say no, upload nothing; when I name sessions to leave out too, leave them out first."
        ),
        Run::Periodic => format!(
            "5. Mark each session you read and kept as checked: `{program} sessions checked <id>...`, many ids at once. Only checked sessions go: one you did not read stays here.\n\
             6. Upload nothing: archestra uploads the checked sessions after you, or asks the person first.\n\
             7. End with a short summary: how many sessions can go, and each one you left out with its reason."
        ),
    };
    format!(
        "My Claude Code sessions are about to be uploaded to Archestra, where the people of my organization may read them. Before they go, leave out the private ones.

1. Run `{list}`. It lists each session the next upload sends: its id, project, folder, size, title and the path of its transcript (a JSONL file).
2. Read each transcript. Don't judge a session by its title or folder alone: skim its first messages, then search it for names, email addresses, keys, amounts and pasted messages.
3. Leave a session out when it holds any of these:
{private}4. Leave each one out with `{program} sessions leave-out <id> --why \"<reason>\"`. The reason names the kind of data in a few words, never the data itself: \"customer contract terms\", not the customer's name.
{end}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_list() -> String {
        let home = tempfile::tempdir().unwrap();
        list(home.path())
    }

    #[test]
    fn a_filter_uploads_the_rest_and_the_periodic_run_only_leaves_out() {
        let filter = prompt("archestra", Run::Filter, &default_list());
        assert!(filter.contains("Run `archestra sessions list --new`."));
        assert!(filter.contains("`archestra sessions leave-out <id> --why \"<reason>\"`"));
        assert!(filter.contains("ask me whether to upload them, and stop until I answer"));
        assert!(
            filter.contains("Only when I say yes, upload them: `archestra sessions upload --now`.")
        );
        assert!(filter.contains("When you are not sure, leave it out."));

        let periodic = prompt("/opt/archestra", Run::Periodic, &default_list());
        assert!(periodic.contains("Run `/opt/archestra sessions list --new --unreviewed`."));
        assert!(periodic.contains("uploaded to Archestra"));
        assert!(periodic.contains("Upload nothing"));
        assert!(periodic.contains("`/opt/archestra sessions checked <id>...`"));
        assert!(!periodic.contains("upload --now"));
    }

    #[test]
    fn the_person_changes_the_list_and_the_notes_and_empty_lines_stay_out() {
        let home = tempfile::tempdir().unwrap();
        let default = list(home.path());
        assert!(default.starts_with("- data of customers or partners"));
        assert!(default.ends_with("When you are not sure, leave it out."));
        assert!(!default.contains('#'));
        assert!(
            prompt("archestra", Run::Filter, &default).contains(
                "these:\n   - data of customers or partners: who they are with deal terms or contracts, or their own data;\n"
            )
        );

        let path = file_to_edit(home.path()).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), DEFAULT_LIST);
        fs::write(&path, "# mine\n\n- anything about the Acme pilot.\n").unwrap();
        assert_eq!(list(home.path()), "- anything about the Acme pilot.");
        file_to_edit(home.path()).unwrap();
        assert_eq!(list(home.path()), "- anything about the Acme pilot.");

        fs::write(&path, "# only notes\n").unwrap();
        assert_eq!(list(home.path()), default);
    }
}
