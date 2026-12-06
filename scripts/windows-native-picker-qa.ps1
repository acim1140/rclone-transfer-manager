param(
    [Parameter(Mandatory = $true)] [int] $ProcessId,
    [Parameter(Mandatory = $true)] [string] $FixtureRoot
)

$ErrorActionPreference = 'Stop'
$target = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\src-tauri\target')).Path
$root = (Resolve-Path -LiteralPath $FixtureRoot).Path
$app = Get-Process -Id $ProcessId
if (!$root.StartsWith($target + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $app.ProcessName -ne 'alirdrive' -or !$app.Path.StartsWith($target + '\debug\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Only the isolated AlirDrive QA window and its fixture files can be used.'
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AlirDrivePickerWindow {
    private delegate bool EnumProc(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr state);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(
        IntPtr window, uint message, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool PostMessage(
        IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    public static IntPtr Find(uint pid, string title) {
        var found = IntPtr.Zero;
        EnumWindows((window, state) => {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (pid != owner) return true;
            var name = new StringBuilder(256);
            GetWindowText(window, name, name.Capacity);
            if (name.ToString() != title) return true;
            found = window;
            return false;
        }, IntPtr.Zero);
        return found;
    }
    public static bool Select(IntPtr dialog, string names) {
        var edit = IntPtr.Zero;
        var open = IntPtr.Zero;
        EnumChildWindows(dialog, (window, state) => {
            if (!IsWindowVisible(window)) return true;
            var type = new StringBuilder(128);
            GetClassName(window, type, type.Capacity);
            if (type.ToString() == "Button" && GetDlgCtrlID(window) == 1) open = window;
            if (type.ToString() == "Edit") {
                for (var parent = window; parent != IntPtr.Zero && parent != dialog; parent = GetParent(parent)) {
                    if (GetDlgCtrlID(parent) != 1148) continue;
                    edit = window;
                    break;
                }
            }
            return true;
        }, IntPtr.Zero);
        if (edit == IntPtr.Zero || open == IntPtr.Zero) return false;
        IntPtr result;
        if (SendMessageTimeout(edit, 0x000C, IntPtr.Zero, names, 2, 2000, out result) == IntPtr.Zero || result == IntPtr.Zero) {
            throw new InvalidOperationException("The native picker rejected the fixture filename list.");
        }
        return PostMessage(open, 0x00F5, IntPtr.Zero, IntPtr.Zero);
    }
}
'@
$one = (Resolve-Path -LiteralPath (Join-Path $root 'upload.txt')).Path
$two = (Resolve-Path -LiteralPath (Join-Path $root 'slow.bin')).Path
$files = '"' + $one + '" "' + $two + '"'
$deadline = [DateTime]::UtcNow.AddSeconds(15)
do {
    $handle = [AlirDrivePickerWindow]::Find([uint32]$ProcessId, 'Select local files to upload')
    if ($handle -ne [IntPtr]::Zero -and [AlirDrivePickerWindow]::Select($handle, $files)) { exit 0 }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
throw 'The expected filename and Open controls in the native fixture picker were unavailable.'
