//! The privacy prompt: what Claude reads before an upload, and how it
//! leaves the private sessions out. One text for "Filter out…" in the tray
//! icon, `archestra sessions filter` and the periodic upload; only its end
//! differs. Claude reads the sessions through this program and their
//! transcripts, marks the private ones with `leave-out`, and in a filter
//! that the person watches, asks them before it uploads the rest.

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
/// types it; `product` is the name of the Archestra.
pub fn prompt(program: &str, product: &str, run: Run) -> String {
    let list = match run {
        Run::Filter => format!("{program} sessions list --new"),
        Run::Periodic => format!("{program} sessions list --new --unreviewed"),
    };
    let end = match run {
        Run::Filter => format!(
            "5. Tell me what you found: how many sessions can go, and each one you left out with its reason. Then ask me whether to upload them, and stop until I answer.\n\
             6. Only when I say yes, upload them: `{program} sessions upload --now`. When I say no, upload nothing; when I name sessions to leave out too, leave them out first."
        ),
        Run::Periodic => "5. Upload nothing: archestra uploads the rest after you, or asks the person first.\n\
             6. End with a short summary: how many sessions can go, and each one you left out with its reason."
            .to_owned(),
    };
    format!(
        "My Claude Code sessions are about to be uploaded to {product}, where the people of my organization may read them. Before they go, leave out the private ones.

1. Run `{list}`. It lists each session the next upload sends: its id, project, folder, size, title and the path of its transcript (a JSONL file).
2. Read each transcript. Don't judge a session by its title or folder alone: skim its first messages, then search it for names, email addresses, keys, amounts and pasted messages.
3. Leave a session out when it holds any of these:
   - data of customers or partners: who they are with deal terms or contracts, or their own data;
   - secrets: API keys, tokens, passwords, private keys, connection strings with credentials;
   - personal life: health, money, family, relationships;
   - HR and hiring: reviews, salaries, candidates;
   - other people's private messages: emails, chats or DMs pasted in;
   - legal matters.
   When you are not sure, leave it out.
4. Leave each one out with `{program} sessions leave-out <id> --why \"<reason>\"`. The reason names the kind of data in a few words, never the data itself: \"customer contract terms\", not the customer's name.
{end}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_filter_uploads_the_rest_and_the_periodic_run_only_leaves_out() {
        let filter = prompt("archestra", "Archestra", Run::Filter);
        assert!(filter.contains("Run `archestra sessions list --new`."));
        assert!(filter.contains("`archestra sessions leave-out <id> --why \"<reason>\"`"));
        assert!(filter.contains("ask me whether to upload them, and stop until I answer"));
        assert!(
            filter.contains("Only when I say yes, upload them: `archestra sessions upload --now`.")
        );
        assert!(filter.contains("When you are not sure, leave it out."));

        let periodic = prompt("/opt/archestra", "Acme", Run::Periodic);
        assert!(periodic.contains("Run `/opt/archestra sessions list --new --unreviewed`."));
        assert!(periodic.contains("uploaded to Acme"));
        assert!(periodic.contains("Upload nothing"));
        assert!(!periodic.contains("upload --now"));
    }
}
