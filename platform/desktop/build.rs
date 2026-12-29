//! The Windows program carries its name, its icon and its manifest as
//! resources: Explorer shows the icon on the file, and the browser's prompt
//! for an `archestra://` link and Task Manager show "Archestra" (the
//! FileDescription) where they would show `archestra.exe`. The manifest
//! gives the dialogs of the tray icon the controls of the system and the
//! scale of each screen, and has Windows make no console window for a
//! start with no terminal (a link, a double-click, the Start menu); a
//! run in a terminal sees no change. The program is signed after the
//! build, so the resources are inside the signature. Other systems get
//! nothing.

use std::env;
use std::path::Path;

/// The icon of the file. The tray icon shows the same file.
const ICON: &str = "assets/archestra.ico";
const MANIFEST: &str = "assets/archestra.manifest";

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={ICON}");
    println!("cargo:rerun-if-changed={MANIFEST}");
    println!("cargo:rerun-if-env-changed=ARCHESTRA_LOCAL_UI_DIR");
    if let Some(dir) = env::var_os("ARCHESTRA_LOCAL_UI_DIR").filter(|dir| !dir.is_empty()) {
        let dir = Path::new(&dir);
        assert!(
            dir.is_absolute() && dir.join("index.html").is_file(),
            "ARCHESTRA_LOCAL_UI_DIR must be the absolute path of a built dist-local \
             (`pnpm --dir frontend build:local`): {}",
            dir.display()
        );
    }
    // The script runs on the build computer: the target is in the variables.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").expect("Cargo sets CARGO_MANIFEST_DIR");
    let path = |file: &str| {
        let path = Path::new(&manifest_dir).join(file);
        path.to_str().expect("a path that is text").to_owned()
    };
    // FileVersion and ProductVersion: `new` takes the crate's version.
    let mut resource = winresource::WindowsResource::new();
    resource
        .set_icon(&path(ICON))
        .set_manifest_file(&path(MANIFEST))
        .set_language(0x0409)
        .set("FileDescription", "Archestra")
        .set("ProductName", "Archestra")
        .set("CompanyName", "Archestra")
        .set("InternalName", "archestra.exe")
        .set("OriginalFilename", "archestra.exe");
    // Only the program: the test programs need no resources.
    if let Err(error) = resource.compile_for("archestra") {
        panic!("the Windows resources of the program could not be compiled: {error}");
    }
}
