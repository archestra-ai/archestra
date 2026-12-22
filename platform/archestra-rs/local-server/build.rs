//! Embeds the built pages: every file under `ARCHESTRA_LOCAL_UI_DIR` becomes an entry of
//! `$OUT_DIR/ui.rs`, `FILES: &[(&str, &[u8])]`, by its path with `/` separators. Unset, the
//! list is empty and the server says the UI was not built.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=ARCHESTRA_LOCAL_UI_DIR");
    let mut files = Vec::new();
    if let Some(dir) = std::env::var_os("ARCHESTRA_LOCAL_UI_DIR").filter(|d| !d.is_empty()) {
        let dir = PathBuf::from(dir);
        let dir = dir
            .canonicalize()
            .unwrap_or_else(|e| panic!("ARCHESTRA_LOCAL_UI_DIR {}: {e}", dir.display()));
        // A directory is watched whole: a file added, changed or removed embeds again.
        println!("cargo:rerun-if-changed={}", dir.display());
        walk(&dir, &dir, &mut files);
        assert!(
            files.iter().any(|(name, _)| name == "index.html"),
            "ARCHESTRA_LOCAL_UI_DIR {} has no index.html",
            dir.display()
        );
    }
    files.sort();
    let mut out = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for (name, path) in &files {
        let path = path.to_str().expect("a UI file path is not UTF-8");
        writeln!(out, "    ({name:?}, include_bytes!({path:?})),").expect("write to a String");
    }
    out.push_str("];\n");
    let target = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR")).join("ui.rs");
    std::fs::write(target, out).expect("write ui.rs");
}

fn walk(root: &Path, dir: &Path, files: &mut Vec<(String, PathBuf)>) {
    let entries = std::fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display()));
    for entry in entries {
        let path = entry.expect("a UI folder entry").path();
        if path.is_dir() {
            walk(root, &path, files);
            continue;
        }
        let name = path
            .strip_prefix(root)
            .expect("under the UI folder")
            .components()
            .map(|c| c.as_os_str().to_str().expect("a UI file name is not UTF-8"))
            .collect::<Vec<_>>()
            .join("/");
        files.push((name, path));
    }
}
