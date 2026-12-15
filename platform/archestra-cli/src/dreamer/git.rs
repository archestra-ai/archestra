//! What git says of a session's folder. A folder that is gone, such as a
//! removed worktree, takes its nearest parent that is left. No git, or no
//! repo, is "".

use std::path::Path;
use std::process::{Command, Stdio};

/// The git remote of a folder: `origin`, else `upstream`, else the first one.
pub(crate) fn remote(cwd: &str) -> String {
    let Some(folder) = existing(cwd) else {
        return String::new();
    };
    let names = git(folder, &["remote"]);
    let names: Vec<&str> = names.split_whitespace().collect();
    let name = ["origin", "upstream"]
        .into_iter()
        .find(|name| names.contains(name))
        .or(names.first().copied());
    match name {
        Some(name) => git(folder, &["remote", "get-url", name]),
        None => String::new(),
    }
}

/// The main checkout of the repo a folder is in: for a worktree, the folder
/// of the repo it belongs to.
pub(crate) fn checkout(cwd: &str) -> String {
    let Some(folder) = existing(cwd) else {
        return String::new();
    };
    let top = git(folder, &["rev-parse", "--show-toplevel"]);
    if top.is_empty() {
        return top;
    }
    let common = git(
        folder,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    );
    match common.strip_suffix("/.git") {
        Some(main) => main.to_owned(),
        None => top,
    }
}

/// The folder, or its nearest parent that is there; none for the root.
fn existing(cwd: &str) -> Option<&Path> {
    let mut folder = Path::new(cwd);
    while !folder.is_dir() {
        folder = folder.parent()?;
    }
    folder.parent().map(|_| folder)
}

/// What git prints, trimmed; "" when it fails.
fn git(folder: &Path, args: &[&str]) -> String {
    Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(folder: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(folder)
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    #[test]
    fn a_folder_gives_the_remote_and_the_checkout_of_its_repo() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("demo");
        fs_create(&repo.join("src"));
        run(&repo, &["init", "-q"]);
        run(
            &repo,
            &["remote", "add", "fork", "git@example.com:me/demo.git"],
        );
        run(
            &repo,
            &["remote", "add", "origin", "git@example.com:org/demo.git"],
        );
        let real = repo.canonicalize().unwrap();

        let gone = repo.join("src").join("removed").join("deeper");
        assert_eq!(
            remote(gone.to_str().unwrap()),
            "git@example.com:org/demo.git"
        );
        // git writes the path in its own way (`C:/...` on Windows).
        let found = checkout(gone.to_str().unwrap());
        assert_eq!(Path::new(&found).canonicalize().unwrap(), real);

        let plain = root.path().join("notes");
        fs_create(&plain);
        assert_eq!(remote(plain.to_str().unwrap()), "");
        assert_eq!(checkout(""), "");
    }

    fn fs_create(path: &Path) {
        std::fs::create_dir_all(path).unwrap();
    }
}
