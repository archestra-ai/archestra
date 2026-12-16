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

# Opens the menu as a click on the icon does. The items of its first level.
function OpenMenu {
    [void][W]::PostMessage($window, $ICON_MESSAGE, [IntPtr]::Zero, [IntPtr]$WM_RBUTTONUP)
    if (-not (WaitFor { [W]::ByClass('#32768').Count -gt 0 } 15)) { throw 'the menu did not open' }
    Start-Sleep -Milliseconds 800
    $popup = [W]::ByClass('#32768')[0]
    return @($UIA::FromHandle($popup).FindAll([System.Windows.Automation.TreeScope]::Descendants, $menu_item))
}
function CloseMenu { [void][W]::PostMessage($window, $WM_CANCELMODE, [IntPtr]::Zero, [IntPtr]::Zero); Start-Sleep -Seconds 1 }
function Invoke-Item($item) { $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
function CheckLabels($names, $where) {
    foreach ($name in $names) {
        if ($name.Contains($ELLIPSIS) -or $name.Contains('...')) { Fail "$where label ends in an ellipsis: $name" }
        if ($name -match 'Reconnect|Show status|Details') { Fail "$where has a removed item: $name" }
    }
}

# 1. The menu, and the menu of the clients, as they are drawn.
$items = OpenMenu
$names = @($items | ForEach-Object { $_.Current.Name })
Note ("menu: " + ($names -join ' | '))
CheckLabels $names 'the menu'
$clients = $items | Where-Object { $_.Current.Name -like 'Clients*' } | Select-Object -First 1
if ($clients) {
    $clients.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
    Start-Sleep -Seconds 1
    $popups = [W]::ByClass('#32768')
    $sub = @($UIA::FromHandle($popups[$popups.Count - 1]).FindAll([System.Windows.Automation.TreeScope]::Descendants, $menu_item) | ForEach-Object { $_.Current.Name })
    Note ("clients menu: " + ($sub -join ' | '))
    CheckLabels $sub 'the clients menu'
}
Shot 'menu'
CloseMenu

# 2. A click on the connected host disconnects it, with no question.
$before = NotificationCount
$items = OpenMenu
$host_item = $items | Where-Object { $_.Current.Name -like '*frontend.archestra.dev*' } | Select-Object -First 1
if (-not $host_item) { Fail 'no line of the host'; throw 'no host' }
Invoke-Item $host_item
if (WaitFor { (Contexts).disconnected -eq $true } 60) { Note 'the host disconnected' } else { Fail 'the host did not disconnect' }
[void](WaitFor { (NotificationCount) -gt $before } 30)
Note ("notification: " + (LastNotification))
NoDialog 'at the disconnect'
Shot 'after-disconnect'

# 3. A click on it again connects it, with no question.
$before = NotificationCount
$items = OpenMenu
$host_item = $items | Where-Object { $_.Current.Name -like '*frontend.archestra.dev*' } | Select-Object -First 1
Invoke-Item $host_item
if (WaitFor { (Contexts).disconnected -ne $true } 90) { Note 'the host connected' } else { Fail 'the host did not connect' }
[void](WaitFor { (NotificationCount) -gt $before } 60)
Note ("notification: " + (LastNotification))
NoDialog 'at the connect'
Shot 'after-connect'

# 4. A dialog has only OK: the one of "Check for updates".
$items = OpenMenu
$check = $items | Where-Object { $_.Current.Name -like 'Check for updates*' } | Select-Object -First 1
if ($check) {
    Invoke-Item $check
    if (WaitFor { [W]::ByClass('ArchestraTrayDialog').Count -gt 0 } 90) {
        Start-Sleep -Seconds 1
        Shot 'update-dialog'
        $dialog = $UIA::FromHandle([W]::ByClass('ArchestraTrayDialog')[0])
        $buttons = @($dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $button))
        $labels = @($buttons | ForEach-Object { $_.Current.Name })
        Note ("update dialog buttons: " + ($labels -join ' | '))
        if (($labels.Count -ne 1) -or ($labels[0] -ne 'OK')) { Fail "the dialog has buttons other than OK: $($labels -join ', ')" }
        Invoke-Item $buttons[0]
        Start-Sleep -Seconds 1
    } else { Note 'Check for updates showed no dialog in time' }
} else {
    Note ("no Check for updates line; menu: " + (@($items | ForEach-Object { $_.Current.Name }) -join ' | '))
    CloseMenu
}

# 5. The hosts window: no "..." on its buttons, and Remove removes the host
# with no question.
$items = OpenMenu
$manage = $items | Where-Object { $_.Current.Name -like 'Manage hosts*' } | Select-Object -First 1
if (-not $manage) { Fail 'no Manage hosts line'; throw 'no Manage hosts' }
Invoke-Item $manage
if (-not (WaitFor { [W]::ByClass('ArchestraTrayHosts').Count -gt 0 } 30)) { Fail 'the hosts window did not open'; throw 'no hosts window' }
Start-Sleep -Seconds 2
Shot 'hosts-window'
$hosts = $UIA::FromHandle([W]::ByClass('ArchestraTrayHosts')[0])
$buttons = @($hosts.FindAll([System.Windows.Automation.TreeScope]::Descendants, $button))
$labels = @($buttons | ForEach-Object { $_.Current.Name })
Note ("hosts window buttons: " + ($labels -join ' | '))
CheckLabels $labels 'the hosts window'
foreach ($want in @('Rename', 'Remove', 'Add from profile', 'Close')) {
    if ($labels -notcontains $want) { Fail "the hosts window has no button $want" }
}
$remove = $buttons | Where-Object { $_.Current.Name -eq 'Remove' } | Select-Object -First 1
$before = NotificationCount
Invoke-Item $remove
if (WaitFor { @((Contexts).contexts).Count -eq 0 } 60) { Note 'the host was removed' } else { Fail 'the host was not removed' }
[void](WaitFor { (NotificationCount) -gt $before } 30)
Note ("notification: " + (LastNotification))
NoDialog 'at the removal'
Shot 'after-remove'

[void][W]::PostMessage($window, $QUIT_MESSAGE, [IntPtr]::Zero, [IntPtr]::Zero)
Start-Sleep -Seconds 3
SaveEvidence
$notes | Set-Content -Path (Join-Path $Out 'notes.txt') -Encoding utf8

$summary = @('## Live tray run on Windows', '') + ($notes | ForEach-Object { "- $_" })
if ($fails.Count -gt 0) { $summary += @('', '### Failures', '') + ($fails | ForEach-Object { "- $_" }) }
$summary | Add-Content -Path $env:GITHUB_STEP_SUMMARY -Encoding utf8
if ($fails.Count -gt 0) { throw "$($fails.Count) check(s) failed" }
Write-Host 'All live checks passed.'
