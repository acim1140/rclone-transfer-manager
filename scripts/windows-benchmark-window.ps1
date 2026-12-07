param([Parameter(Mandatory)] [int]$AppPid, [ValidateSet('background','sample','close')] [string]$Action, [long]$WindowHandle)

$ErrorActionPreference = 'Stop'
$app = Get-Process -Id $AppPid
if ($app.Name -ne 'alirdrive' -or $app.Path -notmatch '\\qa-transfer-first\\(?:baseline|candidate)\\alirdrive\.exe$') {
    throw 'Use a release benchmark app process.'
}
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class BenchmarkWindow {
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int state);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
}
'@
$window = if ($WindowHandle) { [IntPtr]$WindowHandle } else { $app.MainWindowHandle }
if ($window -eq [IntPtr]::Zero) { throw 'The benchmark window is unavailable.' }
$owner = [uint32]0
[void][BenchmarkWindow]::GetWindowThreadProcessId($window, [ref]$owner)
if ($owner -ne $AppPid) { throw 'The benchmark window does not belong to the expected process.' }
if ($Action -eq 'close') {
    [void][BenchmarkWindow]::PostMessage($window, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)
    if (!$app.WaitForExit(6000)) { throw 'The app did not close normally.' }
    exit 0
}
if ($Action -eq 'background') {
    [void][BenchmarkWindow]::ShowWindowAsync($window, 0)
    for ($retry = 0; $retry -lt 30 -and [BenchmarkWindow]::IsWindowVisible($window); $retry++) { Start-Sleep -Milliseconds 100 }
}
$foreground = [uint32]0
[void][BenchmarkWindow]::GetWindowThreadProcessId([BenchmarkWindow]::GetForegroundWindow(), [ref]$foreground)
$children = @(Get-CimInstance Win32_Process -Filter "Name='rclone.exe' AND ParentProcessId=$AppPid").Count
@{ handle = $window.ToInt64(); hidden = ![BenchmarkWindow]::IsWindowVisible($window); minimized = [BenchmarkWindow]::IsIconic($window); foreground = ($foreground -eq $AppPid); appPriority = [string]$app.PriorityClass; rcloneChildren = $children } |
    ConvertTo-Json -Compress
