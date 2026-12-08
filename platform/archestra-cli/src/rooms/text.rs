//! The words of a room: the name of a session, who a message mentions, and how a message is shown to a session. Nothing here
//! reads a file or asks Archestra.

use serde::Deserialize;

/// What runs a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Harness {
    Claude,
    Codex,
    Antigravity,
}

impl Harness {
    /// The word in the name of a session, and in the state file.
    pub(crate) fn word(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
        }
    }

    /// The name as people read it.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Antigravity",
        }
    }

    pub fn from_word(word: &str) -> Self {
        match word {
            "codex" => Self::Codex,
            "antigravity" => Self::Antigravity,
            _ => Self::Claude,
        }
    }
}

/// A file attached to a message.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub(crate) struct FileRef {
    pub id: String,
    pub name: String,
    pub size: u64,
}

/// A message that is in the list of a person: it mentions them, or it
/// replies to a message of theirs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ask {
    /// The person's name.
    pub user_name: String,
    /// They replied to it, or closed it.
    pub closed: bool,
}

/// A message as Archestra gives it. What may be null or left out has a
/// default; the rest must be there.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Message {
    /// Its number in the room, from 1.
    pub seq: u64,
    /// The person who sent it.
    pub user_name: String,
    /// The name of the session that sent it; "" when the person did.
    #[serde(default, deserialize_with = "or_default")]
    pub sender_label: String,
    pub body: String,
    /// The one earlier message it replies to.
    #[serde(default)]
    pub reply_to_seq: Option<u64>,
    #[serde(default, deserialize_with = "or_default")]
    pub files: Vec<FileRef>,
    #[serde(default)]
    pub ask: Option<Ask>,
}

/// A field that is null is as one left out.
pub(crate) fn or_default<'de, D, T>(from: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(from)?.unwrap_or_default())
}

/// The name of a session in its rooms: what runs it, and 4 hex digits made
/// from the whole session id, such as `claude-8e82`. The session does not
/// choose it, and it never changes for an id.
pub(crate) fn handle(harness: Harness, session: &str) -> String {
    named(harness.word(), session)
}

/// The name of a session that named itself: the word it chose and the tag
/// of its id, which keeps two sessions with one word apart.
pub(crate) fn named(word: &str, session: &str) -> String {
    format!("{word}-{}", tag(session))
}

/// A word a session may name itself with: a letter, then letters, digits
/// and hyphens, 20 characters at most, in lower case.
pub(crate) fn is_name_word(word: &str) -> bool {
    word.len() <= 20
        && word.starts_with(|c: char| c.is_ascii_lowercase())
        && !word.ends_with('-')
        && word
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// 4 hex digits made from the whole of `text` (FNV-1a, folded to 16 bits),
/// the same for the same text on every machine and in every version. Every
/// byte of the text changes them, so ids that start alike, as those made at
/// the same moment do, and ids that end alike get different ones.
fn tag(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    let folded = hash ^ (hash >> 16) ^ (hash >> 32) ^ (hash >> 48);
    format!("{:04x}", folded as u16)
}

/// A name without case and white space, as mentions compare them.
pub(crate) fn squash(name: &str) -> String {
    name.to_lowercase().split_whitespace().collect()
}

/// How a person is mentioned: their name without white space.
pub(crate) fn person_handle(name: &str) -> String {
    name.split_whitespace().collect()
}

/// The names `body` mentions, each as `squash` gives it: an `@name` that
/// does not follow a letter or a digit, as the one in an address does.
pub(crate) fn mentioned(body: &str) -> Vec<String> {
    let names = body.match_indices('@').filter_map(|(at, _)| {
        if body[..at]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
        {
            return None;
        }
        let word: String = body[at + 1..]
            .chars()
            .take_while(|c| c.is_alphanumeric() || "-_.".contains(*c))
            .collect();
        Some(squash(word.trim_end_matches('.'))).filter(|name| !name.is_empty())
    });
    names.collect()
}

/// The person in whose list a new message is: the first person of the room
/// that it mentions, or else the person who wrote the message it replies to;
/// never the person who posts it themselves (`own_post`: the person posts,
/// not one of their sessions). Archestra takes a member by their exact name,
/// so a mention is matched with the names of the room's people.
pub(crate) fn listed_for(
    body: &str,
    people: &[String],
    me: &str,
    own_post: bool,
    parent: Option<&Message>,
) -> Option<String> {
    let own = |name: &str| own_post && squash(name) == squash(me);
    let person = |mention: String| {
        let mut all = people.iter().map(String::as_str).chain([me]);
        all.find(|name| squash(name) == mention && !own(name))
    };
    if let Some(name) = mentioned(body).into_iter().find_map(person) {
        return Some(name.to_owned());
    }
    parent
        .filter(|parent| parent.sender_label.is_empty() && !own(&parent.user_name))
        .map(|parent| parent.user_name.clone())
}

/// At most `max` characters of `text`, with `...` where it was cut.
pub(crate) fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let cut: String = text.chars().take(max).collect();
    format!("{cut}...")
}

/// One line of untrusted text: control characters out, and not too long.
pub(crate) fn one_line(text: &str, max: usize) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    clip(flat.trim(), max)
}

/// Untrusted text of several lines: its control characters out, but for
/// the ends of its lines.
pub(crate) fn lines(text: &str) -> String {
    let plain = |c: char| if c.is_control() && c != '\n' { ' ' } else { c };
    text.chars().map(plain).collect()
}

/// A message as `rooms read` and `rooms wait` show it. The text is a teammate's:
/// its control characters are taken out, and its further lines are set in,
/// so that it cannot pass for a line of the program's own.
pub(crate) fn show(message: &Message, max: usize) -> String {
    let user = one_line(&person_handle(&message.user_name), 60);
    let who = if message.sender_label.is_empty() {
        format!("@{user}")
    } else {
        format!("@{} via @{user}", one_line(&message.sender_label, 40))
    };
    let mut shown = format!("#{} {who}", message.seq);
    if let Some(to) = message.reply_to_seq {
        shown += &format!(", reply to #{to}");
    }
    // A message whose text mentions the person says itself whose list it
    // is in; it is said only for a reply, and for one that is closed.
    if let Some(ask) = &message.ask
        && (ask.closed
            || !mentioned(&message.body).contains(&squash(&person_handle(&ask.user_name))))
    {
        let state = if ask.closed { ", closed" } else { "" };
        let user = one_line(&person_handle(&ask.user_name), 60);
        shown += &format!(", in the list of @{user}{state}");
    }
    let body = lines(&message.body);
    shown += &format!(": {}", clip(body.trim(), max).replace('\n', "\n    "));
    for file in &message.files {
        shown += &format!(
            "\n    file {} {} ({} bytes)",
            one_line(&file.id, 80),
            one_line(&file.name, 120),
            file.size
        );
    }
    shown
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(seq: u64, sender: &str, body: &str) -> Message {
        Message {
            seq,
            user_name: "Ada Lovelace".to_owned(),
            sender_label: sender.to_owned(),
            body: body.to_owned(),
            ..Message::default()
        }
    }

    #[test]
    fn the_name_of_a_session_has_its_agent_and_a_tag_of_its_id() {
        let id = "0b5c6f2e-1111-2222-3333-444455556666";
        let name = handle(Harness::Claude, id);
        // The same id gives the same name; an id that differs in one
        // character, at its start or at its end, another one.
        assert_eq!(name, handle(Harness::Claude, id));
        assert_ne!(name, handle(Harness::Claude, &id.replacen('0', "1", 1)));
        assert_ne!(
            name,
            handle(Harness::Claude, &format!("{}7", &id[..id.len() - 1]))
        );
        assert_ne!(handle(Harness::Claude, "s1"), handle(Harness::Claude, "s2"));
    }

    #[test]
    fn a_mention_is_a_name_after_an_at_that_is_not_in_an_address() {
        assert_eq!(
            mentioned("@claude-8e82 and @Ada.Lovelace. not ada@example.com, @"),
            ["claude-8e82", "ada.lovelace"]
        );
    }

    #[test]
    fn a_message_is_in_the_list_of_the_person_it_mentions_or_replies_to() {
        let people = ["Ada Lovelace".to_owned(), "Grace Hopper".to_owned()];
        let from_person = message(3, "", "which branch?");
        let from_session = message(3, "claude-8e82", "which branch?");
        let listed = |body: &str, own_post: bool, parent: Option<&Message>| {
            listed_for(body, &people, "Grace Hopper", own_post, parent)
        };
        assert_eq!(
            listed("@adalovelace look", false, None).as_deref(),
            Some("Ada Lovelace")
        );
        // A session of Grace mentions Grace: in her list. Grace herself: not.
        assert_eq!(
            listed("@GraceHopper done", false, None).as_deref(),
            Some("Grace Hopper")
        );
        assert_eq!(listed("@GraceHopper done", true, None), None);
        // A reply goes to the person who wrote the message, not to a session.
        assert_eq!(
            listed("main", false, Some(&from_person)).as_deref(),
            Some("Ada Lovelace")
        );
        assert_eq!(listed("main", false, Some(&from_session)), None);
        assert_eq!(listed("no one", false, None), None);
    }

    #[test]
    fn a_message_is_shown_with_its_session_and_its_person() {
        let mut shown = message(7, "claude-8e82", "first\nsecond\u{7}");
        shown.reply_to_seq = Some(3);
        shown.files = vec![FileRef {
            id: "f1".to_owned(),
            name: "trace.txt".to_owned(),
            size: 12,
        }];
        assert_eq!(
            show(&shown, usize::MAX),
            "#7 @claude-8e82 via @AdaLovelace, reply to #3: first\n    second\n    file f1 trace.txt (12 bytes)"
        );
        assert_eq!(
            show(&message(8, "", "hi"), usize::MAX),
            "#8 @AdaLovelace: hi"
        );
        // Whose list a message is in is said where its text does not.
        let mut asked = message(10, "claude-8e82", "@GraceHopper which branch?");
        let ask = |closed| {
            Some(Ask {
                user_name: "Grace Hopper".to_owned(),
                closed,
            })
        };
        asked.ask = ask(false);
        assert_eq!(
            show(&asked, usize::MAX),
            "#10 @claude-8e82 via @AdaLovelace: @GraceHopper which branch?"
        );
        asked.ask = ask(true);
        assert!(show(&asked, usize::MAX).contains(", in the list of @GraceHopper, closed:"));
        asked.body = "main".to_owned();
        asked.ask = ask(false);
        assert!(show(&asked, usize::MAX).contains(", in the list of @GraceHopper:"));
        assert_eq!(
            show(&message(9, "", "abcdef"), 3),
            "#9 @AdaLovelace: abc..."
        );
    }
}
