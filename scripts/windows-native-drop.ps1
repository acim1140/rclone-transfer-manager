param(
    [Parameter(Mandatory = $true)] [int] $ProcessId,
    [Parameter(Mandatory = $true)] [int] $ClientX,
    [Parameter(Mandatory = $true)] [int] $ClientY,
    [Parameter(Mandatory = $true)] [string] $FixtureRoot,
    [Parameter(Mandatory = $true)] [string] $Items
)

$ErrorActionPreference = 'Stop'
$targetRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\src-tauri\target')).Path
$fixture = (Resolve-Path -LiteralPath $FixtureRoot).Path
if (!$fixture.StartsWith($targetRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use an isolated fixture directory inside the Rust target directory.'
}
$paths = [string[]]@(foreach ($item in $Items.Split('|')) {
    $resolved = (Resolve-Path -LiteralPath $item).Path
    if (!$resolved.StartsWith($fixture + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The drag source must be inside the selected fixture directory.'
    }
    $resolved
})
$app = Get-Process -Id $ProcessId
if (!$app.MainWindowHandle -or $app.ProcessName -ne 'alirdrive' -or !$app.Path.StartsWith($targetRoot + '\debug\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The destination must be a running development AlirDrive window.'
}

Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class AlirDriveNativeDrop {
    [StructLayout(LayoutKind.Sequential)]
    private struct Point32 { public int X; public int Y; }
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter,
        int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point32 point);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point32 point);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point32 point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);

    public static void Transfer(IntPtr window, int x, int y, string[] paths) {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        const uint KeepVisible = 0x0040 | 0x0001 | 0x0002;
        if (!SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, KeepVisible)) {
            throw new InvalidOperationException("The isolated AlirDrive window could not be brought forward.");
        }
        try {
            TransferToVisibleWindow(window, x, y, paths);
        } finally {
            SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, KeepVisible);
        }
    }

    private static void TransferToVisibleWindow(IntPtr window, int x, int y, string[] paths) {
        var target = new Point32 { X = x, Y = y };
        if (!ClientToScreen(window, ref target)) throw new InvalidOperationException("Cannot locate the QA drop target.");
        if (GetAncestor(WindowFromPoint(target), 2) != window) {
            throw new InvalidOperationException("The QA folder row must be visible in the AlirDrive window.");
        }
        var screen = Screen.FromPoint(new Point(target.X, target.Y)).WorkingArea;
        var sourceX = target.X - 180 >= screen.Left ? target.X - 180 : target.X + 35;
        var sourceY = Math.Max(screen.Top, Math.Min(target.Y - 30, screen.Bottom - 65));
        Point32 original;
        GetCursorPos(out original);
        var completed = DragDropEffects.None;
        using (var form = new Form {
            Text = "AlirDrive QA drag source", StartPosition = FormStartPosition.Manual,
            FormBorderStyle = FormBorderStyle.FixedToolWindow, TopMost = true, ShowInTaskbar = false,
            Location = new Point(sourceX, sourceY), Size = new Size(135, 65)
        }) {
            var source = new Label { Text = "QA fixture", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter };
            form.Controls.Add(source);
            source.MouseDown += (sender, e) => {
                if (e.Button != MouseButtons.Left) return;
                var data = new DataObject(DataFormats.FileDrop, paths);
                completed = source.DoDragDrop(data, DragDropEffects.Copy);
                form.Close();
            };
            using (var timeout = new System.Windows.Forms.Timer { Interval = 5000 }) {
                timeout.Tick += (sender, e) => form.Close();
                form.Shown += (sender, e) => {
                    timeout.Start();
                    var start = source.PointToScreen(new Point(source.Width / 2, source.Height / 2));
                    ThreadPool.QueueUserWorkItem(_ => {
                        SetCursorPos(start.X, start.Y);
                        mouse_event(2, 0, 0, 0, UIntPtr.Zero);
                        for (var step = 1; step <= 16; step++) {
                            Thread.Sleep(28);
                            SetCursorPos(start.X + (target.X - start.X) * step / 16,
                                start.Y + (target.Y - start.Y) * step / 16);
                        }
                        Thread.Sleep(200);
                        mouse_event(4, 0, 0, 0, UIntPtr.Zero);
                    });
                };
                Application.Run(form);
            }
        }
        Point32 end;
        if (GetCursorPos(out end) && end.X == target.X && end.Y == target.Y) {
            SetCursorPos(original.X, original.Y);
        }
        if (completed != DragDropEffects.Copy) throw new InvalidOperationException("Windows did not accept the fixture drop.");
    }
}
'@

[AlirDriveNativeDrop]::Transfer($app.MainWindowHandle, $ClientX, $ClientY, $paths)
