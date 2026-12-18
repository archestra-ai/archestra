//! The variant of the program: the release, or on macOS a dev build signed
//! with an Apple Development certificate. A dev build keeps everything of
//! its own apart from the release, so that both can be on one Mac: its
//! folder (`~/.archestra-dev`), the launchd job of its MCP bridge, its app
//! (`~/Applications/Archestra Dev.app`) and its Keychain service. What a
//! computer has once (the setup of each connected app, `archestra` on the
//! `PATH`, the `archestra://` links) is the variant's that set it up last.
//!
//! Every other build is the release's variant: on Windows and Linux every
//! build, and on macOS a build that no team signed (a plain `cargo build`,
//! the tests), which keeps its sign-ins in a file
//! ([`crate::grant::secrets`]).

/// The names of one variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Names {
    /// The folder in the home folder ([`crate::layout::archestra_dir`]).
    pub folder: &'static str,
    /// The folder of the app in `~/Applications`.
    pub app: &'static str,
    /// The id of the app (`CFBundleIdentifier`).
    pub bundle_id: &'static str,
    /// The launchd job of the MCP bridge.
    pub bridge_label: &'static str,
}

/// The release's names.
pub const RELEASE: Names = Names {
    folder: ".archestra",
    app: "Archestra.app",
    bundle_id: "ai.archestra.connect",
    bridge_label: "ai.archestra.mcp-bridge",
};

/// The names of a dev build signed with an Apple Development certificate.
pub const DEV: Names = Names {
    folder: ".archestra-dev",
    app: "Archestra Dev.app",
    bundle_id: "ai.archestra.connect.dev",
    bridge_label: "ai.archestra.dev.mcp-bridge",
};

/// The names of this program's variant.
pub fn names() -> Names {
    if is_dev() { DEV } else { RELEASE }
}

/// This program is a dev build signed with an Apple Development
/// certificate. The app that the program writes in `~/Applications` is
/// signed ad hoc, so in it the name of the app says the variant.
#[cfg(target_os = "macos")]
pub fn is_dev() -> bool {
    use std::sync::OnceLock;

    use crate::grant::secrets::{Signer, signer};

    static DEV_BUILD: OnceLock<bool> = OnceLock::new();
    *DEV_BUILD.get_or_init(|| match own_app_name() {
        Some(app) if app == DEV.app => true,
        Some(app) if app == RELEASE.app => false,
        _ => signer() == Signer::Developer,
    })
}

#[cfg(not(target_os = "macos"))]
pub fn is_dev() -> bool {
    false
}

/// The name of the app this program runs in, as `Archestra.app`.
#[cfg(target_os = "macos")]
fn own_app_name() -> Option<String> {
    let program = std::env::current_exe().ok()?;
    let app = crate::tray::launcher::app_of_program(&program)?;
    Some(app.file_name()?.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A test binary is no dev build signed by a team: it is the
    /// release's variant, with the release's names.
    #[test]
    fn a_test_build_has_the_release_names() {
        assert!(!is_dev());
        assert_eq!(names(), RELEASE);
    }

    /// Each name of a dev build differs from the release's, so that the two
    /// never share a file, a job or an app.
    #[test]
    fn a_dev_build_shares_no_name_with_the_release() {
        assert_ne!(DEV.folder, RELEASE.folder);
        assert_ne!(DEV.app, RELEASE.app);
        assert_ne!(DEV.bundle_id, RELEASE.bundle_id);
        assert_ne!(DEV.bridge_label, RELEASE.bridge_label);
    }
}
