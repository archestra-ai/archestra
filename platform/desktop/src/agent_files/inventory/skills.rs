//! The skills of a folder (`<folder>/<name>/SKILL.md`) as the inventory
//! reports them: each with the digest of its whole folder, and for a user's
//! own skill its text and its other files.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use super::{Encoding, HarnessId, Skill, SkillFile, SkillSource};
use crate::agent_files::description;

/// The most files of one skill that go; the rest stay behind.
const FILES_MAX: usize = 500;
/// The largest file of a skill that goes.
const FILE_MAX: u64 = 10 * 1024 * 1024;
/// The most files looked at in one skill's folder.
const WALK_MAX: usize = 10_000;
/// Folders inside a skill that are not the skill's own.
const SKIPPED_DIRS: &[&str] = &[".git", "node_modules"];

/// The skills found so far, for one harness: a folder reached twice (through
/// a link, or as both a user's and a project's folder) is reported once, the
/// first time.
pub(super) struct Found<'a> {
    pub harness: HarnessId,
    pub list: &'a mut Vec<Skill>,
    seen: HashSet<PathBuf>,
}

impl<'a> Found<'a> {
    pub(super) fn new(harness: HarnessId, list: &'a mut Vec<Skill>) -> Self {
        Self {
            harness,
            list,
            seen: HashSet::new(),
        }
    }

    /// The skills of `folder`, `<folder>/<name>/SKILL.md`, in name order.
    /// Folders whose names start with `.` and those in `skip` are not
    /// skills.
    pub(super) fn folder(
        &mut self,
        folder: &Path,
        source: SkillSource,
        source_ref: Option<&str>,
        skip: &[&str],
    ) {
        let Ok(entries) = fs::read_dir(folder) else {
            return;
        };
        let mut dirs: Vec<(String, PathBuf)> = entries
            .flatten()
            .map(|entry| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                )
            })
            .filter(|(name, _)| !name.starts_with('.') && !skip.contains(&name.as_str()))
            .collect();
        dirs.sort();
        for (_, dir) in dirs {
            self.skill(&dir, source, source_ref);
        }
    }

    /// Every skill below `folder`, at any depth up to `depth`: the folders
    /// with a `SKILL.md`. `source` says where the skill of a folder is from.
    pub(super) fn tree(
        &mut self,
        folder: &Path,
        source: &dyn Fn(&Path) -> SkillSource,
        depth: usize,
    ) {
        if folder.join("SKILL.md").is_file() {
            self.skill(folder, source(folder), None);
            return;
        }
        if depth == 0 {
            return;
        }
        let Ok(entries) = fs::read_dir(folder) else {
            return;
        };
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        dirs.sort();
        for dir in dirs {
            self.tree(&dir, source, depth - 1);
        }
    }

    fn skill(&mut self, dir: &Path, source: SkillSource, source_ref: Option<&str>) {
        let file = dir.join("SKILL.md");
        if !file.is_file() {
            return;
        }
        let real = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
        if !self.seen.insert(real.clone()) {
            return;
        }
        let Ok(text) = fs::read(&file) else {
            return;
        };
        let text = String::from_utf8_lossy(&text).into_owned();
        let name = front_matter_name(&text).unwrap_or_else(|| {
            dir.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()
        });
        let files = walk(&real);
        let own = source == SkillSource::User;
        self.list.push(Skill {
            harness: self.harness,
            source,
            source_ref: source_ref.map(str::to_owned),
            name,
            description: description(&text),
            digest: digest(&files),
            content: own.then_some(text),
            files: if own { upload(&files) } else { Vec::new() },
            file: real.join("SKILL.md"),
        });
    }
}

/// The `name:` of a skill's front matter.
fn front_matter_name(text: &str) -> Option<String> {
    let rest = text.strip_prefix("---")?;
    let front = rest.split("\n---").next()?;
    front.lines().find_map(|line| {
        let value = line.strip_prefix("name:")?.trim().trim_matches(['"', '\'']);
        (!value.is_empty()).then(|| value.to_owned())
    })
}

/// A file of a skill's folder: its path in the folder, with `/`.
struct Entry {
    path: String,
    file: PathBuf,
    size: u64,
}

/// The files of a skill's folder in path order. Links are followed, but a
/// folder reached again (a loop) is not; `.git` and `node_modules` are
/// skipped.
fn walk(root: &Path) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut visited = HashSet::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        let real = dir.canonicalize().unwrap_or_else(|_| dir.clone());
        if !visited.insert(real) {
            continue;
        }
        let Ok(read) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            if entries.len() >= WALK_MAX {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let relative = format!("{prefix}{name}");
            // `metadata` follows a link: a broken one is skipped.
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                if !SKIPPED_DIRS.contains(&name.as_str()) {
                    stack.push((path, format!("{relative}/")));
                }
            } else if meta.is_file() {
                entries.push(Entry {
                    path: relative,
                    file: path,
                    size: meta.len(),
                });
            }
        }
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    entries
}

/// SHA-256 over the files in path order: each its path, a zero byte, its
/// size and its bytes. A file too large to send counts by its path and size.
fn digest(files: &[Entry]) -> String {
    use std::fmt::Write as _;

    let mut context = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    for entry in files {
        context.update(entry.path.as_bytes());
        context.update(&[0]);
        context.update(&entry.size.to_le_bytes());
        if entry.size <= FILE_MAX
            && let Ok(bytes) = fs::read(&entry.file)
        {
            context.update(&bytes);
        }
    }
    let mut hex = String::with_capacity(64);
    for byte in context.finish().as_ref() {
        // Writing to a String does not fail.
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// The files of a user's skill but `SKILL.md`: the first [`FILES_MAX`],
/// each at most [`FILE_MAX`].
fn upload(files: &[Entry]) -> Vec<SkillFile> {
    files
        .iter()
        .filter(|entry| entry.path != "SKILL.md" && entry.size <= FILE_MAX)
        .take(FILES_MAX)
        .filter_map(|entry| {
            let bytes = fs::read(&entry.file).ok()?;
            Some(match String::from_utf8(bytes) {
                Ok(text) => SkillFile {
                    path: entry.path.clone(),
                    content: text,
                    encoding: Encoding::Utf8,
                },
                Err(error) => SkillFile {
                    path: entry.path.clone(),
                    content: crate::connect::base64::encode(error.as_bytes()),
                    encoding: Encoding::Base64,
                },
            })
        })
        .collect()
}
