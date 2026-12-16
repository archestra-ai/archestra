# Temporary: drives the real tray icon of PR #12347 on a Windows runner.
# The checks match the macOS live run: no "..." on labels, no Reconnect or
# Show status, a click on the host disconnects and connects it with no
# question, Remove in the hosts window removes it with no question, and a
# dialog has only OK.
param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class W {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string n);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr m);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr m, uint item, StringBuilder s, int n, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr m, int pos);
    [DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr m, uint item, uint flags);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc p, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    // The labels of a menu, its submenus indented; separators are "---".
    public static List<string> MenuLabels(IntPtr menu, string indent) {
        List<string> found = new List<string>();
        int count = GetMenuItemCount(menu);
        for (int i = 0; i < count; i++) {
            StringBuilder text = new StringBuilder(512);
            GetMenuString(menu, (uint)i, text, 512, 0x400);
            uint state = GetMenuState(menu, (uint)i, 0x400);
            found.Add(indent + ((state & 0x800) != 0 ? "---" : text.ToString()));
            IntPtr sub = GetSubMenu(menu, i);
            if (sub != IntPtr.Zero) { found.AddRange(MenuLabels(sub, indent + "  ")); }
        }
        return found;
    }
    // The buttons of a window: their handle and their text.
    public static List<KeyValuePair<IntPtr, string>> Buttons(IntPtr parent) {
        List<KeyValuePair<IntPtr, string>> found = new List<KeyValuePair<IntPtr, string>>();
        EnumChildWindows(parent, delegate (IntPtr h, IntPtr l) {
            StringBuilder cls = new StringBuilder(64);
            GetClassName(h, cls, 64);
            if (cls.ToString() == "Button" && IsWindowVisible(h)) {
                StringBuilder text = new StringBuilder(256);
                GetWindowText(h, text, 256);
                found.Add(new KeyValuePair<IntPtr, string>(h, text.ToString()));
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }
    public static List<IntPtr> ByClass(string cls) {
        List<IntPtr> found = new List<IntPtr>();
        EnumWindows(delegate (IntPtr h, IntPtr l) {
            StringBuilder name = new StringBuilder(256);
            GetClassName(h, name, 256);
            if (name.ToString() == cls && IsWindowVisible(h)) { found.Add(h); }
            return true;
        }, IntPtr.Zero);
        return found;
    }
}
"@

$ELLIPSIS = [string][char]0x2026
$WM_APP = 0x8000
$ICON_MESSAGE = $WM_APP + 1
$QUIT_MESSAGE = $WM_APP + 4
$WM_RBUTTONUP = 0x205
$WM_CANCELMODE = 0x1F
$UIA = [System.Windows.Automation.AutomationElement]
$fails = New-Object System.Collections.Generic.List[string]
$notes = New-Object System.Collections.Generic.List[string]
function Note($text) { Write-Host $text; $notes.Add($text) }
function Fail($text) { Write-Host "FAIL: $text"; $fails.Add($text) }

New-Item -ItemType Directory -Force -Path $Out | Out-Null
$shot = 0
function Shot($name) {
    $script:shot += 1
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
    $file = Join-Path $Out ("{0:D2}-{1}.png" -f $script:shot, $name)
    $bitmap.Save($file)
    $graphics.Dispose(); $bitmap.Dispose()
}

# A home of its own, with one host: the deployment of the macOS live run.
$home_dir = Join-Path $env:RUNNER_TEMP 'tray-home'
$archestra = Join-Path $home_dir '.archestra'
New-Item -ItemType Directory -Force -Path $archestra | Out-Null
$contexts_file = Join-Path $archestra 'contexts.json'
@'
{"format":1,"current":"c0ffee01","contexts":[{"id":"c0ffee01","name":"frontend.archestra.dev","baseUrl":"https://frontend.archestra.dev","appName":"Archestra","setupRefresh":true}]}
'@ | Set-Content -Path $contexts_file -Encoding ascii
$log_file = Join-Path $archestra 'tray\tray.log'
function Contexts { Get-Content -Raw $contexts_file | ConvertFrom-Json }
function NotificationCount {
    if (-not (Test-Path $log_file)) { return 0 }
    return @(Select-String -Path $log_file -SimpleMatch 'a notification').Count
}
function LastNotification {
    if (-not (Test-Path $log_file)) { return '' }
    $line = Select-String -Path $log_file -SimpleMatch 'a notification' | Select-Object -Last 1
    if ($line) { return $line.Line } else { return '' }
}
function WaitFor([scriptblock]$Condition, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
function NoDialog($when) {
    $dialogs = [W]::ByClass('ArchestraTrayDialog')
    if ($dialogs.Count -gt 0) { Fail "a dialog opened $when" } else { Note "no dialog $when" }
}

$env:USERPROFILE = $home_dir
$env:HOME = $home_dir
$exe_path = (Resolve-Path $Exe).Path
function SaveEvidence {
    if (Test-Path $log_file) { Copy-Item $log_file (Join-Path $Out 'tray.log') -Force }
    Get-ChildItem -Recurse $archestra -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName } | Set-Content (Join-Path $Out 'home-files.txt')
}
$tray = Start-Process -FilePath $exe_path -ArgumentList 'tray', '--foreground' -PassThru `
    -RedirectStandardOutput (Join-Path $Out 'tray-stdout.txt') -RedirectStandardError (Join-Path $Out 'tray-stderr.txt')
Note "tray started, pid $($tray.Id), home $home_dir"
if (-not (WaitFor { [W]::FindWindow('ArchestraTray', [NullString]::Value) -ne [IntPtr]::Zero } 60)) {
    Fail 'the window of the tray icon did not appear'
    if ($tray.HasExited) { Note "the tray ended with code $($tray.ExitCode)" } else { Note 'the tray still runs' }
    SaveEvidence
    foreach ($f in @('tray-stdout.txt', 'tray-stderr.txt', 'tray.log')) {
        $path = Join-Path $Out $f
        if (Test-Path $path) { Write-Host "----- $f"; Get-Content $path | Select-Object -Last 40 | ForEach-Object { Write-Host $_ } }
    }
    Get-Process | Where-Object { $_.ProcessName -like 'archestra*' } | ForEach-Object { Write-Host "process: $($_.Id) $($_.ProcessName) $($_.MainWindowTitle)" }
    throw 'no tray window'
}
$window = [W]::FindWindow('ArchestraTray', [NullString]::Value)
Start-Sleep -Seconds 8

$menu_item = New-Object System.Windows.Automation.PropertyCondition($UIA::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
$button = New-Object System.Windows.Automation.PropertyCondition($UIA::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)

# Opens the menu as a click on the icon does. The labels of its first level
# (separators "---"), and its window.
$MN_GETHMENU = 0x01E1
$WM_KEYDOWN = 0x100
$VK_DOWN = 0x28
$VK_RETURN = 0x0D
$BM_CLICK = 0xF5
$script:popup = [IntPtr]::Zero
function OpenMenu {
    [void][W]::PostMessage($window, $ICON_MESSAGE, [IntPtr]::Zero, [IntPtr]$WM_RBUTTONUP)
    if (-not (WaitFor { [W]::ByClass('#32768').Count -gt 0 } 15)) { throw 'the menu did not open' }
    Start-Sleep -Milliseconds 800
    $script:popup = [W]::ByClass('#32768')[0]
    $menu = [W]::SendMessage($script:popup, $MN_GETHMENU, [IntPtr]::Zero, [IntPtr]::Zero)
    return @([W]::MenuLabels($menu, '') | Where-Object { -not $_.StartsWith('  ') })
}
function AllLabels {
    $menu = [W]::SendMessage($script:popup, $MN_GETHMENU, [IntPtr]::Zero, [IntPtr]::Zero)
    return @([W]::MenuLabels($menu, ''))
}
function CloseMenu { [void][W]::PostMessage($window, $WM_CANCELMODE, [IntPtr]::Zero, [IntPtr]::Zero); Start-Sleep -Seconds 1 }
# Chooses the first line whose label matches, with the keys of the menu:
# Down once per line before it that is not a separator, then Enter.
function Choose($labels, $pattern) {
    $steps = 0
    foreach ($label in $labels) {
        if ($label -ne '---') { $steps += 1 }
        if ($label -like $pattern) {
            for ($i = 0; $i -lt $steps; $i++) {
                [void][W]::PostMessage($script:popup, $WM_KEYDOWN, [IntPtr]$VK_DOWN, [IntPtr]::Zero)
                Start-Sleep -Milliseconds 150
            }
            [void][W]::PostMessage($script:popup, $WM_KEYDOWN, [IntPtr]$VK_RETURN, [IntPtr]::Zero)
            return $true
        }
    }
    CloseMenu
    return $false
}
function CheckLabels($names, $where) {
    foreach ($name in $names) {
        if ($name.Contains($ELLIPSIS) -or $name.Contains('...')) { Fail "$where label ends in an ellipsis: $name" }
        if ($name -match 'Reconnect|Show status|Details') { Fail "$where has a removed item: $name" }
    }
}
function ClickButton($parent, $text) {
    $b = [W]::Buttons($parent) | Where-Object { $_.Value -eq $text } | Select-Object -First 1
    if (-not $b) { return $false }
    [void][W]::SendMessage($b.Key, $BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
    return $true
}

# 1. Every line of the menu, its submenus included.
$top = OpenMenu
$all = AllLabels
Note ("menu: " + ($all -join ' | '))
CheckLabels $all 'the menu'
Shot 'menu'
CloseMenu

# 2. A click on the host disconnects it, with no question.
$before = NotificationCount
$top = OpenMenu
if (-not (Choose $top '*frontend.archestra.dev*')) { Fail 'no line of the host'; throw 'no host' }
if (WaitFor { (Contexts).disconnected -eq $true } 60) { Note 'the host disconnected' } else { Fail 'the host did not disconnect' }
[void](WaitFor { (NotificationCount) -gt $before } 30)
Note ("notification: " + (LastNotification))
NoDialog 'at the disconnect'
Shot 'after-disconnect'

# 3. A click on it again connects it, with no question.
$before = NotificationCount
$top = OpenMenu
[void](Choose $top '*frontend.archestra.dev*')
if (WaitFor { (Contexts).disconnected -ne $true } 90) { Note 'the host connected' } else { Fail 'the host did not connect' }
[void](WaitFor { (NotificationCount) -gt $before } 60)
Note ("notification: " + (LastNotification))
NoDialog 'at the connect'
Shot 'after-connect'

# 4. A dialog has only OK: the one of "Check for updates".
$top = OpenMenu
if (Choose $top 'Check for updates*') {
    if (WaitFor { [W]::ByClass('ArchestraTrayDialog').Count -gt 0 } 90) {
        Start-Sleep -Seconds 1
        Shot 'update-dialog'
        $dialog = [W]::ByClass('ArchestraTrayDialog')[0]
        $labels = @([W]::Buttons($dialog) | ForEach-Object { $_.Value })
        Note ("update dialog buttons: " + ($labels -join ' | '))
        if (($labels.Count -ne 1) -or ($labels[0] -ne 'OK')) { Fail "the dialog has buttons other than OK: $($labels -join ', ')" }
        [void](ClickButton $dialog 'OK')
        if (-not (WaitFor { [W]::ByClass('ArchestraTrayDialog').Count -eq 0 } 15)) { Fail 'OK did not close the dialog' }
    } else { Note 'Check for updates showed no dialog in time' }
} else { Note 'no Check for updates line' }

# 5. The hosts window: no "..." on its buttons, and Remove removes the host
# with no question.
$top = OpenMenu
if (-not (Choose $top 'Manage hosts*')) { Fail 'no Manage hosts line'; throw 'no Manage hosts' }
if (-not (WaitFor { [W]::ByClass('ArchestraTrayHosts').Count -gt 0 } 30)) { Fail 'the hosts window did not open'; throw 'no hosts window' }
Start-Sleep -Seconds 2
Shot 'hosts-window'
$hosts = [W]::ByClass('ArchestraTrayHosts')[0]
$labels = @([W]::Buttons($hosts) | ForEach-Object { $_.Value })
Note ("hosts window buttons: " + ($labels -join ' | '))
CheckLabels $labels 'the hosts window'
foreach ($want in @('Rename', 'Remove', 'Add from profile', 'Close')) {
    if ($labels -notcontains $want) { Fail "the hosts window has no button $want" }
}
$before = NotificationCount
[void](ClickButton $hosts 'Remove')
$gone = { (-not (Test-Path $contexts_file)) -or (@((Contexts).contexts).Count -eq 0) }
if (WaitFor $gone 60) { Note 'the host was removed' } else { Fail 'the host was not removed' }
[void](WaitFor { (NotificationCount) -gt $before } 30)
Note ("notification: " + (LastNotification))
NoDialog 'at the removal'
Shot 'after-remove'
[void](ClickButton $hosts 'Close')

[void][W]::PostMessage($window, $QUIT_MESSAGE, [IntPtr]::Zero, [IntPtr]::Zero)
Start-Sleep -Seconds 3
SaveEvidence
$notes | Set-Content -Path (Join-Path $Out 'notes.txt') -Encoding utf8

$summary = @('## Live tray run on Windows', '') + ($notes | ForEach-Object { "- $_" })
if ($fails.Count -gt 0) { $summary += @('', '### Failures', '') + ($fails | ForEach-Object { "- $_" }) }
$summary | Add-Content -Path $env:GITHUB_STEP_SUMMARY -Encoding utf8
if ($fails.Count -gt 0) { throw "$($fails.Count) check(s) failed" }
Write-Host 'All live checks passed.'
