//! Marked blocks in shell profile files (contract-startup-check §3): which
//! files, and the text of one block in them.
//!
//! A block is the text between two marker lines:
//!
//! ```text
//! # >>> archestra claude-code-startup-check >>>
//! ...
//! # <<< archestra claude-code-startup-check <<<
//! ```
//!
//! It is replaced in place when its markers are there, else appended at the
//! end of the file (after a line end, when the file has no final one). The
//! file's line ends are kept, and everything outside the block stays byte
//! for byte. A file in UTF-16 (with its byte-order mark, as Windows
//! PowerShell 5.1 can write a profile) is edited as text and written back
//! in UTF-16; any other file is edited as bytes.

use std::ops::Range;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::files::bytes_hash;
use super::plan::Shells;

/// The system whose profile files a step writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Os {
    /// macOS and Linux: bash and zsh.
    Unix,
    /// PowerShell.
    Windows,
}

impl Os {
    pub(crate) const CURRENT: Self = if cfg!(windows) {
        Self::Windows
    } else {
        Self::Unix
    };

    /// The line end of a new file.
    fn line_end(self) -> &'static [u8] {
        match self {
            Self::Unix => b"\n",
            Self::Windows => b"\r\n",
        }
    }
}

/// The shell a profile file belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Shell {
    Bash,
    Zsh,
    Powershell,
}

impl Shell {
    /// The text of the block for this shell, when the plan has one.
    pub(crate) fn text(self, shells: &Shells) -> Option<&str> {
        match self {
            Self::Bash => shells.bash.as_deref(),
            Self::Zsh => shells.zsh.as_deref(),
            Self::Powershell => shells.powershell.as_deref(),
        }
    }
}

/// The profile files of a system, in order:
///
/// - bash: `~/.bashrc`, and one login profile: the first that exists of
///   `~/.bash_profile`, `~/.bash_login`, `~/.profile`, else `~/.profile`;
/// - zsh: `${ZDOTDIR:-$HOME}/.zshrc`;
/// - PowerShell: `profile.ps1` in `<Documents>\WindowsPowerShell` and in
///   `<Documents>\PowerShell`, for each of the two folders that exists, else
///   in `<Documents>\WindowsPowerShell`.
pub(crate) fn profile_files(
    os: Os,
    home: &Path,
    zdotdir: Option<&Path>,
    documents: &Path,
) -> Vec<(PathBuf, Shell)> {
    match os {
        Os::Unix => {
            let login = [".bash_profile", ".bash_login", ".profile"]
                .iter()
                .map(|name| home.join(name))
                .find(|path| path.exists())
                .unwrap_or_else(|| home.join(".profile"));
            vec![
                (home.join(".bashrc"), Shell::Bash),
                (login, Shell::Bash),
                (zdotdir.unwrap_or(home).join(".zshrc"), Shell::Zsh),
            ]
        }
        Os::Windows => {
            let folders: Vec<PathBuf> = ["WindowsPowerShell", "PowerShell"]
                .iter()
                .map(|name| documents.join(name))
                .filter(|folder| folder.is_dir())
                .collect();
            let folders = if folders.is_empty() {
                vec![documents.join("WindowsPowerShell")]
            } else {
                folders
            };
            folders
                .into_iter()
                .map(|folder| (folder.join("profile.ps1"), Shell::Powershell))
                .collect()
        }
    }
}

/// The two marker lines of a block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Markers {
    start: String,
    end: String,
}

impl Markers {
    pub(crate) fn new(block: &str) -> Self {
        Self {
            start: format!("# >>> archestra {block} >>>"),
            end: format!("# <<< archestra {block} <<<"),
        }
    }

    /// `true` when a line of `text` is one of the marker lines.
    pub(crate) fn in_text(&self, text: &str) -> bool {
        text.lines()
            .any(|line| line.trim_end() == self.start || line.trim_end() == self.end)
    }

    fn is(marker: &str, line: &[u8]) -> bool {
        line.trim_ascii_end() == marker.as_bytes()
    }
}

/// Why a profile file cannot be changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProfileError {
    /// A start marker with no end marker after it.
    NoEnd { start: String, end: String },
    /// A UTF-16 file that is not valid UTF-16.
    NotText,
}

impl ProfileError {
    /// A plain message about `file`.
    pub(crate) fn message(&self, file: &Path) -> String {
        match self {
            Self::NoEnd { start, end } => format!(
                "{} has the line \"{start}\" but no line \"{end}\" after it. Remove the first line or add the second, then try again",
                file.display()
            ),
            Self::NotText => format!("{} is not text that archestra can read", file.display()),
        }
    }
}

/// How a profile file stores its text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    /// UTF-8, or any encoding whose line ends and markers are ASCII: edited
    /// as bytes.
    Bytes,
    Utf16Le,
    Utf16Be,
}

/// The text of a profile file: UTF-8 bytes (or the file's own bytes), and
/// how they go back into the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Text {
    pub encoding: Encoding,
    pub bytes: Vec<u8>,
}

impl Text {
    pub(crate) fn decode(raw: &[u8]) -> Result<Self, ProfileError> {
        let (encoding, body) = match raw {
            [0xFF, 0xFE, body @ ..] => (Encoding::Utf16Le, body),
            [0xFE, 0xFF, body @ ..] => (Encoding::Utf16Be, body),
            _ => {
                return Ok(Self {
                    encoding: Encoding::Bytes,
                    bytes: raw.to_vec(),
                });
            }
        };
        if body.len() % 2 != 0 {
            return Err(ProfileError::NotText);
        }
        let units: Vec<u16> = body
            .chunks_exact(2)
            .map(|pair| match encoding {
                Encoding::Utf16Be => u16::from_be_bytes([pair[0], pair[1]]),
                _ => u16::from_le_bytes([pair[0], pair[1]]),
            })
            .collect();
        let text = String::from_utf16(&units).map_err(|_| ProfileError::NotText)?;
        Ok(Self {
            encoding,
            bytes: text.into_bytes(),
        })
    }

    /// The bytes of the file. A UTF-16 file keeps its byte-order mark.
    pub(crate) fn encode(&self) -> Vec<u8> {
        let units = || {
            String::from_utf8_lossy(&self.bytes)
                .encode_utf16()
                .collect::<Vec<_>>()
        };
        match self.encoding {
            Encoding::Bytes => self.bytes.clone(),
            Encoding::Utf16Le => [0xFF, 0xFE]
                .into_iter()
                .chain(units().into_iter().flat_map(u16::to_le_bytes))
                .collect(),
            Encoding::Utf16Be => [0xFE, 0xFF]
                .into_iter()
                .chain(units().into_iter().flat_map(u16::to_be_bytes))
                .collect(),
        }
    }
}

/// Where a block is in a text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Found {
    /// From the start of the start marker line to the end of the end marker
    /// line, with its line end.
    pub whole: Range<usize>,
    /// The text between the marker lines.
    pub inner: Range<usize>,
}

/// Finds the first block. A start marker with no end marker after it is an
/// error; an end marker alone is ignored.
pub(crate) fn find(bytes: &[u8], markers: &Markers) -> Result<Option<Found>, ProfileError> {
    let mut lines = lines(bytes);
    while let Some(line) = lines.next() {
        if !Markers::is(&markers.start, &bytes[line.text.clone()]) {
            continue;
        }
        for end in lines.by_ref() {
            if Markers::is(&markers.end, &bytes[end.text.clone()]) {
                return Ok(Some(Found {
                    whole: line.text.start..end.next,
                    inner: line.next..end.text.start,
                }));
            }
        }
        return Err(ProfileError::NoEnd {
            start: markers.start.clone(),
            end: markers.end.clone(),
        });
    }
    Ok(None)
}

/// The SHA-256 of the text of a block (the `wrote` of its undo entry).
pub(crate) fn inner_hash(bytes: &[u8], markers: &Markers) -> Option<String> {
    find(bytes, markers)
        .ok()
        .flatten()
        .map(|found| bytes_hash(&bytes[found.inner]))
}

/// What putting a block into a text gives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Put {
    pub bytes: Vec<u8>,
    /// The text that was between the markers before; `None`: no block.
    pub replaced: Option<Vec<u8>>,
    /// A line end was added after the last line of the file.
    pub added_line_end: bool,
    /// The SHA-256 of the text now between the markers.
    pub wrote: String,
}

/// Puts `text` between the markers: in place, or appended.
pub(crate) fn put(
    bytes: &[u8],
    markers: &Markers,
    text: &str,
    os: Os,
) -> Result<Put, ProfileError> {
    let line_end = line_end_of(bytes).unwrap_or_else(|| os.line_end());
    let inner = with_line_ends(text, line_end);
    let wrote = bytes_hash(&inner);
    if let Some(found) = find(bytes, markers)? {
        let mut out = bytes[..found.inner.start].to_vec();
        out.extend_from_slice(&inner);
        out.extend_from_slice(&bytes[found.inner.end..]);
        return Ok(Put {
            bytes: out,
            replaced: Some(bytes[found.inner].to_vec()),
            added_line_end: false,
            wrote,
        });
    }
    let added_line_end = !bytes.is_empty() && !bytes.ends_with(b"\n");
    let mut out = bytes.to_vec();
    if added_line_end {
        out.extend_from_slice(line_end);
    }
    out.extend_from_slice(markers.start.as_bytes());
    out.extend_from_slice(line_end);
    out.extend_from_slice(&inner);
    out.extend_from_slice(markers.end.as_bytes());
    out.extend_from_slice(line_end);
    Ok(Put {
        bytes: out,
        replaced: None,
        added_line_end,
        wrote,
    })
}

/// What taking a block out of a text gives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TakeOut {
    /// There is no block: nothing to do.
    Absent,
    /// The block holds other text than the setup wrote (or lost its end
    /// marker): it stays.
    Changed,
    /// The text with the block's earlier text put back, or with the block
    /// removed.
    Done(Vec<u8>),
}

/// Undoes [`put`]: when the block still has `wrote`, puts `replaced` back
/// between the markers, or removes the marker lines and the text between
/// them (and the line end `put` added, when the block is still last).
pub(crate) fn take_out(
    bytes: &[u8],
    markers: &Markers,
    wrote: &str,
    replaced: Option<&[u8]>,
    added_line_end: bool,
) -> TakeOut {
    let found = match find(bytes, markers) {
        Ok(Some(found)) => found,
        Ok(None) => return TakeOut::Absent,
        Err(_) => return TakeOut::Changed,
    };
    if bytes_hash(&bytes[found.inner.clone()]) != wrote {
        return TakeOut::Changed;
    }
    let (keep_to, inserted) = match replaced {
        Some(text) => (found.inner.start, text),
        None => {
            let mut start = found.whole.start;
            if added_line_end && found.whole.end == bytes.len() {
                if bytes[..start].ends_with(b"\r\n") {
                    start -= 2;
                } else if bytes[..start].ends_with(b"\n") {
                    start -= 1;
                }
            }
            (start, &[][..])
        }
    };
    let rest = if replaced.is_some() {
        found.inner.end
    } else {
        found.whole.end
    };
    let mut out = bytes[..keep_to].to_vec();
    out.extend_from_slice(inserted);
    out.extend_from_slice(&bytes[rest..]);
    TakeOut::Done(out)
}

/// The text between the markers as an undo entry keeps it: text, or the
/// bytes in base64 when they are not UTF-8.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BlockText {
    Text(String),
    #[serde(rename_all = "camelCase")]
    Bytes {
        content_base64: String,
    },
}

impl BlockText {
    pub(crate) fn of(bytes: &[u8]) -> Self {
        match std::str::from_utf8(bytes) {
            Ok(text) => Self::Text(text.to_owned()),
            Err(_) => Self::Bytes {
                content_base64: super::base64::encode(bytes),
            },
        }
    }

    pub(crate) fn bytes(&self) -> Vec<u8> {
        match self {
            Self::Text(text) => text.clone().into_bytes(),
            Self::Bytes { content_base64 } => {
                super::base64::decode(content_base64).unwrap_or_default()
            }
        }
    }
}

/// The line end of a text: that of its first line, if it has one.
fn line_end_of(bytes: &[u8]) -> Option<&'static [u8]> {
    let newline = bytes.iter().position(|&byte| byte == b'\n')?;
    Some(if newline > 0 && bytes[newline - 1] == b'\r' {
        b"\r\n"
    } else {
        b"\n"
    })
}

/// `text` with `line_end` after each of its lines, the last one too.
fn with_line_ends(text: &str, line_end: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() + 16);
    if text.is_empty() {
        return out;
    }
    let text = text.strip_suffix('\n').unwrap_or(text);
    for line in text.split('\n') {
        out.extend_from_slice(line.strip_suffix('\r').unwrap_or(line).as_bytes());
        out.extend_from_slice(line_end);
    }
    out
}

/// One line: its text (no line end), and where the next line starts.
struct Line {
    text: Range<usize>,
    next: usize,
}

fn lines(bytes: &[u8]) -> impl Iterator<Item = Line> + '_ {
    let mut at = 0;
    std::iter::from_fn(move || {
        if at >= bytes.len() {
            return None;
        }
        let start = at;
        let (end, next) = match bytes[start..].iter().position(|&byte| byte == b'\n') {
            Some(offset) => {
                let newline = start + offset;
                let end = if newline > start && bytes[newline - 1] == b'\r' {
                    newline - 1
                } else {
                    newline
                };
                (end, newline + 1)
            }
            None => (bytes.len(), bytes.len()),
        };
        at = next;
        Some(Line {
            text: start..end,
            next,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const BLOCK: &str = "claude-code-startup-check";
    const TEXT: &str = "claude() {\n  command claude \"$@\"\n}\n";

    fn markers() -> Markers {
        Markers::new(BLOCK)
    }

    /// Puts the block in, then takes it out: the exact bytes come back.
    fn round_trip(before: &[u8], os: Os) -> Vec<u8> {
        let put = put(before, &markers(), TEXT, os).expect("put");
        let found = find(&put.bytes, &markers()).expect("find").expect("block");
        assert_eq!(bytes_hash(&put.bytes[found.inner.clone()]), put.wrote);
        assert_eq!(
            take_out(
                &put.bytes,
                &markers(),
                &put.wrote,
                put.replaced.as_deref(),
                put.added_line_end
            ),
            TakeOut::Done(before.to_vec())
        );
        put.bytes
    }

    #[test]
    fn a_block_is_appended_and_taken_out_byte_for_byte() {
        let after = round_trip(b"export A=1\n", Os::Unix);
        assert_eq!(
            String::from_utf8(after).expect("utf-8"),
            "export A=1\n# >>> archestra claude-code-startup-check >>>\nclaude() {\n  command claude \"$@\"\n}\n# <<< archestra claude-code-startup-check <<<\n"
        );
        // No final line end: one is added, and taken out again.
        let after = round_trip(b"export A=1", Os::Unix);
        assert!(after.starts_with(b"export A=1\n# >>> archestra"));
        // CRLF files keep CRLF, also inside the block.
        let after = round_trip(b"$a = 1\r\n", Os::Unix);
        assert!(!after.windows(2).any(|w| w[1] == b'\n' && w[0] != b'\r'));
        // A new or empty file: the line end of the system.
        let after = round_trip(b"", Os::Windows);
        assert!(after.ends_with(b"<<<\r\n"));
        assert_eq!(
            round_trip(b"", Os::Unix)
                .iter()
                .filter(|&&b| b == b'\r')
                .count(),
            0
        );
        // Bytes that are not UTF-8 stay as they are.
        round_trip(b"# caf\xe9\n", Os::Unix);
    }

    #[test]
    fn an_existing_block_is_replaced_in_place() {
        let before = b"a\n# >>> archestra claude-code-startup-check >>>\nold\n# <<< archestra claude-code-startup-check <<<\nb\n";
        let put = put(before, &markers(), TEXT, Os::Unix).expect("put");
        assert_eq!(
            String::from_utf8(put.bytes.clone()).expect("utf-8"),
            format!(
                "a\n# >>> archestra claude-code-startup-check >>>\n{TEXT}# <<< archestra claude-code-startup-check <<<\nb\n"
            )
        );
        assert_eq!(put.replaced.as_deref(), Some(&b"old\n"[..]));
        assert_eq!(
            take_out(&put.bytes, &markers(), &put.wrote, Some(b"old\n"), false),
            TakeOut::Done(before.to_vec())
        );
        // The same text again changes nothing.
        let again = super::put(&put.bytes, &markers(), TEXT, Os::Unix).expect("again");
        assert_eq!(again.bytes, put.bytes);
        // A block in the middle is removed with nothing around it.
        let middle = b"a\n# >>> archestra claude-code-startup-check >>>\nx\n# <<< archestra claude-code-startup-check <<<\nb\n";
        let wrote = bytes_hash(b"x\n");
        assert_eq!(
            take_out(middle, &markers(), &wrote, None, true),
            TakeOut::Done(b"a\nb\n".to_vec())
        );
    }

    #[test]
    fn a_changed_or_broken_block_stays() {
        let put = put(b"a\n", &markers(), TEXT, Os::Unix).expect("put");
        let mut edited = put.bytes.clone();
        let at = edited.len() - 50;
        edited.insert(at, b'#');
        assert_eq!(
            take_out(&edited, &markers(), &put.wrote, None, false),
            TakeOut::Changed
        );
        assert_eq!(
            take_out(b"a\n", &markers(), &put.wrote, None, false),
            TakeOut::Absent
        );
        let broken = b"a\n# >>> archestra claude-code-startup-check >>>\nx\n";
        assert!(matches!(
            super::put(broken, &markers(), TEXT, Os::Unix),
            Err(ProfileError::NoEnd { .. })
        ));
        assert_eq!(
            take_out(broken, &markers(), &put.wrote, None, false),
            TakeOut::Changed
        );
        // Another block's markers are not this block's.
        let other = Markers::new("other");
        assert_eq!(find(&put.bytes, &other).expect("find"), None);
        assert!(markers().in_text("x\n# <<< archestra claude-code-startup-check <<<  \n"));
        assert!(!markers().in_text("echo '# >>> archestra claude-code-startup-check >>>'"));
    }

    #[test]
    fn a_utf16_profile_stays_utf16() {
        for bom in [[0xFF, 0xFE], [0xFE, 0xFF]] {
            let mut raw = bom.to_vec();
            for unit in "$x = 'é'\r\n".encode_utf16() {
                raw.extend(if bom[0] == 0xFF {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                });
            }
            let text = Text::decode(&raw).expect("decode");
            assert_eq!(text.bytes, "$x = 'é'\r\n".as_bytes());
            assert_eq!(text.encode(), raw);
            let put = put(&text.bytes, &markers(), "a\n", Os::Windows).expect("put");
            let written = Text {
                encoding: text.encoding,
                bytes: put.bytes.clone(),
            }
            .encode();
            assert_eq!(&written[..2], &bom);
            let back = Text::decode(&written).expect("decode");
            assert_eq!(back.bytes, put.bytes);
        }
        assert_eq!(
            Text::decode(&[0xFF, 0xFE, 0x41]),
            Err(ProfileError::NotText)
        );
    }

    #[test]
    fn each_system_has_its_profile_files() {
        let dir = tempfile::tempdir().expect("dir");
        let home = dir.path();
        let documents = home.join("Documents");
        let names = |os, zdotdir: Option<&Path>| -> Vec<(PathBuf, Shell)> {
            profile_files(os, home, zdotdir, &documents)
        };
        assert_eq!(
            names(Os::Unix, None),
            vec![
                (home.join(".bashrc"), Shell::Bash),
                (home.join(".profile"), Shell::Bash),
                (home.join(".zshrc"), Shell::Zsh),
            ]
        );
        std::fs::write(home.join(".bash_login"), "").expect("write");
        std::fs::write(home.join(".profile"), "").expect("write");
        let zdotdir = home.join("zsh");
        assert_eq!(
            names(Os::Unix, Some(&zdotdir)),
            vec![
                (home.join(".bashrc"), Shell::Bash),
                (home.join(".bash_login"), Shell::Bash),
                (zdotdir.join(".zshrc"), Shell::Zsh),
            ]
        );
        assert_eq!(
            names(Os::Windows, None),
            vec![(
                documents.join("WindowsPowerShell").join("profile.ps1"),
                Shell::Powershell
            )]
        );
        std::fs::create_dir_all(documents.join("PowerShell")).expect("mkdir");
        assert_eq!(
            names(Os::Windows, None),
            vec![(
                documents.join("PowerShell").join("profile.ps1"),
                Shell::Powershell
            )]
        );
        std::fs::create_dir_all(documents.join("WindowsPowerShell")).expect("mkdir");
        assert_eq!(names(Os::Windows, None).len(), 2);
    }
}
