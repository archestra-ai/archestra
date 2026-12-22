//! Claude Desktop itself: whether it runs, its quit, and its start (after
//! a setup, and for a click on its line in the tray icon's menu).
//!
//! Claude Desktop reads its configuration only at its start, and writes
//! some of its files while it runs. A setup therefore asks it to quit, as
//! its own Quit does, before the first change, and starts it again after,
//! when it was open. A Desktop that does not quit in time is not forced to:
//! the run changes nothing and asks the person to quit it.
//!
//! - macOS: the app `com.anthropic.claudefordesktop`, which AppKit asks to
//!   quit; no permission to control another app is needed. It starts
//!   with the environment of the login session, as the Dock starts it, and
//!   not with the environment of this run.
//! - Windows: its processes, by where they were installed (the per-user
//!   installer or the package), as Archestra's installer finds them: the
//!   name alone also matches Claude Code's sessions. Its window is closed,
//!   and where it went to the tray, Windows asks it to end its session, as
//!   before an update.
//! - Linux: the processes of the user whose program is `claude-desktop`,
//!   which get SIGTERM.

use std::time::{Duration, Instant};

use super::Location;

/// How long the app has to quit: it asks the person about work that is not
/// saved, and ends the sessions it runs.
const QUIT_WAIT: Duration = Duration::from_secs(120);

const STILL_OPEN: &str =
    "Claude Desktop did not quit. Finish what runs there, quit Claude Desktop, then try again";

/// Waits until `running` says no, for [`QUIT_WAIT`] at most.
fn wait_for_quit(running: impl Fn() -> bool) -> Result<(), String> {
    let deadline = Instant::now() + QUIT_WAIT;
    while running() {
        if Instant::now() >= deadline {
            return Err(STILL_OPEN.to_owned());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod system {
    use std::process::{Command, Stdio};

    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;

    use super::Location;

    const BUNDLE: &str = "com.anthropic.claudefordesktop";

    /// The main program of the app, as the path of a process ends.
    const PROGRAM: &str = "/Claude.app/Contents/MacOS/Claude";

    /// A process of this user runs the app's program. The system is asked
    /// for the processes as they are now, which AppKit knows only on a main
    /// run loop, and for the program file of each, not for its arguments: a
    /// shell, an editor or a search that only names the app is not the app,
    /// and Claude Code (`claude`) is another program.
    pub(super) fn is_running(_: &Location<'_>) -> bool {
        runs_the_app(&programs_of_this_user())
    }

    /// One of the program files is the app's.
    pub(super) fn runs_the_app(programs: &[String]) -> bool {
        programs.iter().any(|program| program.ends_with(PROGRAM))
    }

    /// The program file of each process of this user, as the system has
    /// them now (`libproc`). A process that ends meanwhile, or whose file
    /// the system does not tell, is left out.
    pub(super) fn programs_of_this_user() -> Vec<String> {
        // SAFETY: with no buffer the call only counts the processes.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // Room for the processes that start between the two calls.
        let room = usize::try_from(count).unwrap_or(0) + 256;
        let mut pids: Vec<libc::pid_t> = vec![0; room];
        let Ok(bytes) = libc::c_int::try_from(room * size_of::<libc::pid_t>()) else {
            return Vec::new();
        };
        // SAFETY: the buffer is `bytes` long and lives for the call, which
        // writes at most that much and returns how many ids it wrote.
        let listed = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(usize::try_from(listed).unwrap_or(0).min(room));
        // SAFETY: getuid only asks the OS.
        let user = unsafe { libc::getuid() };
        pids.into_iter()
            .filter(|pid| *pid > 0)
            .filter_map(|pid| program_of(pid, user))
            .collect()
    }

    /// The program file of the process `pid`, when it is one of `user`.
    fn program_of(pid: libc::pid_t, user: libc::uid_t) -> Option<String> {
        // SAFETY: a struct of integers and byte arrays: all zeros is a value.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = libc::c_int::try_from(size_of::<libc::proc_bsdinfo>()).ok()?;
        // SAFETY: `info` is `size` long and lives for the call, which writes
        // at most that much.
        let read = unsafe {
            libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
        };
        if read != size || info.pbi_uid != user {
            return None;
        }
        let mut path = [0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let room = u32::try_from(path.len()).ok()?;
        // SAFETY: `path` is `room` long and lives for the call, which writes
        // at most that much and returns the length of what it wrote.
        let length = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), room) };
        let length = usize::try_from(length).ok().filter(|length| *length > 0)?;
        Some(String::from_utf8_lossy(path.get(..length)?).into_owned())
    }

    pub(super) fn quit(at: &Location<'_>) -> Result<(), String> {
        let bundle = NSString::from_str(BUNDLE);
        let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle);
        for app in &apps {
            app.terminate();
        }
        super::wait_for_quit(|| is_running(at))
    }

    /// Starts the app with the `open` command, which hands the app its own
    /// environment on top of the one of the login session. So `open` runs
    /// with an empty environment, and the app starts as the Dock starts it:
    /// with the session's `HOME` and `PATH`, and nothing of this run. An app
    /// that got another `HOME` (a run with a home folder of its own) does
    /// not find the login keychain, cannot read what it keeps encrypted
    /// there, and signs the person out; a variable of a terminal can break
    /// it in other ways.
    pub(super) fn open(_: &Location<'_>, front: bool) -> Result<(), String> {
        // `-g`: it starts behind the window the person works in.
        let arguments: &[&str] = if front {
            &["-b", BUNDLE]
        } else {
            &["-g", "-b", BUNDLE]
        };
        let status = Command::new("/usr/bin/open")
            .args(arguments)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|error| error.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("macOS did not start it".to_owned())
        }
    }
}

#[cfg(windows)]
mod system {
    use std::process::{Command, Stdio};

    use super::Location;

    /// Claude Desktop's own processes, by where they were installed: the
    /// per-user installer of before, or the package.
    const PROCESSES: &str = r#"function Get-DesktopProcess {
  $squirrel = $env:LOCALAPPDATA.TrimEnd('\') + '\AnthropicClaude\'
  $packages = @(Get-AppxPackage | Where-Object { $_.Name -in @('Claude', 'AnthropicPBC.Claude') } | ForEach-Object { '*\WindowsApps\' + $_.Name + '_*__' + $_.PublisherId + '\*' })
  @(Get-Process Claude -ErrorAction SilentlyContinue | Where-Object {
    $path = $_.Path
    $path -and ($path.StartsWith($squirrel, [StringComparison]::OrdinalIgnoreCase) -or @($packages | Where-Object { $path -like $_ }).Count -gt 0)
  })
}
"#;

    /// Closes its window, then asks the main process to end its session as
    /// Windows does before an update (Restart Manager), which also ends a
    /// Desktop that lives on in the tray. It is never forced.
    const QUIT: &str = r#"$source = 'using System; using System.Runtime.InteropServices; using System.Text;
public static class DesktopRestartManager {
  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint session, uint files, string[] fileNames, uint count, RM_UNIQUE_PROCESS[] processes, uint services, string[] serviceNames);
  [DllImport("rstrtmgr.dll")] static extern int RmShutdown(uint session, uint flags, IntPtr callback);
  public static int Shutdown(int id, long started) {
    uint session;
    int rc = RmStartSession(out session, 0, new StringBuilder(64));
    if (rc != 0) return rc;
    try {
      var process = new RM_UNIQUE_PROCESS();
      process.dwProcessId = id;
      process.ProcessStartTime.dwLowDateTime = (int)(started & 0xFFFFFFFF);
      process.ProcessStartTime.dwHighDateTime = (int)(started >> 32);
      rc = RmRegisterResources(session, 0, null, 1, new[] { process }, 0, null);
      return rc != 0 ? rc : RmShutdown(session, 0, IntPtr.Zero);
    } finally { RmEndSession(session); }
  }
}'
Get-DesktopProcess | ForEach-Object { [void]$_.CloseMainWindow() }
$p = Get-DesktopProcess
if ($p) { $p | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue }
$desktop = @(Get-DesktopProcess)
if ($desktop.Count -gt 0) {
  if (-not ('DesktopRestartManager' -as [type])) { Add-Type -TypeDefinition $source }
  $ids = @($desktop | ForEach-Object { $_.Id })
  $parents = @{}
  Get-CimInstance Win32_Process -Filter "Name = 'claude.exe'" | ForEach-Object { $parents[[int]$_.ProcessId] = [int]$_.ParentProcessId }
  $desktop | Where-Object { $ids -notcontains $parents[[int]$_.Id] } | ForEach-Object {
    [void][DesktopRestartManager]::Shutdown($_.Id, $_.StartTime.ToFileTime())
  }
}
"#;

    const OPEN: &str = r#"$p = Get-AppxPackage | Where-Object { $_.Name -in @('Claude', 'AnthropicPBC.Claude') } | Select-Object -First 1
if ($p) {
  $m = Get-AppxPackageManifest -Package $p.PackageFullName
  $a = $m.Package.Applications.Application | Where-Object { $_.Executable -match 'Claude[.]exe$' } | Select-Object -First 1
  if (-not $a) { exit 1 }
  Start-Process ('shell:AppsFolder\' + $p.PackageFamilyName + '!' + $a.Id)
} else {
  $exe = Join-Path $env:LOCALAPPDATA 'AnthropicClaude\Claude.exe'
  if (-not (Test-Path $exe)) { exit 1 }
  Start-Process $exe
}
"#;

    fn powershell(script: &str) -> Option<String> {
        use std::os::windows::process::CommandExt;
        /// No window for the console of PowerShell.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    }

    pub(super) fn is_running(_: &Location<'_>) -> bool {
        powershell(&format!("{PROCESSES}@(Get-DesktopProcess).Count"))
            .and_then(|count| count.parse::<u32>().ok())
            .is_some_and(|count| count > 0)
    }

    pub(super) fn quit(at: &Location<'_>) -> Result<(), String> {
        powershell(&format!("{PROCESSES}{QUIT}"))
            .ok_or_else(|| "Windows could not ask Claude Desktop to quit".to_owned())?;
        super::wait_for_quit(|| is_running(at))
    }

    pub(super) fn open(_: &Location<'_>, _front: bool) -> Result<(), String> {
        powershell(&format!("{PROCESSES}{OPEN}"))
            .map(|_| ())
            .ok_or_else(|| "Windows did not start it".to_owned())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod system {
    use std::path::PathBuf;
    use std::process::{Command, Stdio};

    use super::Location;
    use crate::connect::command::find_program;

    /// The processes of this user whose program is Claude Desktop's.
    fn processes(at: &Location<'_>) -> Vec<rustix::process::Pid> {
        let Some(program) = find_program("claude-desktop", at.command_env)
            .and_then(|program| std::fs::canonicalize(program).ok())
        else {
            return Vec::new();
        };
        let user = rustix::process::getuid();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter_map(|entry| {
                let pid = entry.file_name().to_str()?.parse::<i32>().ok()?;
                let owner = std::os::unix::fs::MetadataExt::uid(&entry.metadata().ok()?);
                let exe: PathBuf = std::fs::read_link(entry.path().join("exe")).ok()?;
                (owner == user.as_raw() && exe == program)
                    .then(|| rustix::process::Pid::from_raw(pid))
                    .flatten()
            })
            .collect()
    }

    pub(super) fn is_running(at: &Location<'_>) -> bool {
        !processes(at).is_empty()
    }

    pub(super) fn quit(at: &Location<'_>) -> Result<(), String> {
        for pid in processes(at) {
            let _ = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
        }
        super::wait_for_quit(|| is_running(at))
    }

    pub(super) fn open(at: &Location<'_>, _front: bool) -> Result<(), String> {
        let program = find_program("claude-desktop", at.command_env)
            .ok_or_else(|| "the claude-desktop command is not on the PATH".to_owned())?;
        Command::new(program)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

pub(super) fn is_running(at: &Location<'_>) -> bool {
    system::is_running(at)
}

pub(super) fn quit(at: &Location<'_>) -> Result<(), String> {
    system::quit(at)
}

/// Starts Claude Desktop. One that runs already shows its window. `front`:
/// it comes before the other windows (the person asked for it); else it
/// starts behind them where the system can do that (macOS).
pub(super) fn open(at: &Location<'_>, front: bool) -> Result<(), String> {
    system::open(at, front)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::system::{programs_of_this_user, runs_the_app};

    fn programs(files: &[&str]) -> Vec<String> {
        files.iter().map(|file| (*file).to_owned()).collect()
    }

    #[test]
    fn only_a_process_of_the_apps_own_program_counts_as_the_app() {
        assert!(runs_the_app(&programs(&[
            "/sbin/launchd",
            "/Applications/Claude.app/Contents/MacOS/Claude",
            "/bin/zsh",
        ])));
        assert!(runs_the_app(&programs(&[
            "/Users/ada/Applications/Claude.app/Contents/MacOS/Claude"
        ])));
        // Its helpers, Claude Code and a program that is only named so.
        assert!(!runs_the_app(&programs(&[
            "/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper",
            "/Users/ada/Library/Application Support/Claude-3p/claude-code/2.1.354/claude.app/Contents/MacOS/claude",
            "/Applications/Claude.app/Contents/Helpers/disclaimer",
            "/bin/zsh",
        ])));
        assert!(!runs_the_app(&[]));
    }

    /// The system tells the program files of this user's processes with no
    /// other program's help: the test's own is among them.
    #[test]
    fn the_processes_of_this_user_are_read_from_the_system() {
        let this = std::env::current_exe()
            .and_then(std::fs::canonicalize)
            .expect("the test's program");
        let listed = programs_of_this_user();
        assert!(
            listed
                .iter()
                .any(|program| std::fs::canonicalize(program).is_ok_and(|file| file == this)),
            "{} is not among {} programs",
            this.display(),
            listed.len()
        );
    }
}
