param(
    [Parameter(Mandatory = $true)]
    [int] $ProcessId,
    [ValidateRange(1, 30)]
    [int] $Seconds = 6
)

$ErrorActionPreference = 'Stop'
if ((Get-Process -Id $ProcessId).ProcessName -notin @('alirdrive', 'rclone-transfer-manager')) {
    throw 'Specify the AlirDrive or legacy application process ID.'
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class RtmWorkingSet {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint id);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool K32QueryWorkingSet(IntPtr process, IntPtr buffer, int size);

    public static long CountMultiplyMappedBytes(uint id) {
        const uint QueryInformationAndVmRead = 0x410;
        const int ErrorBadLength = 24;
        IntPtr process = OpenProcess(QueryInformationAndVmRead, false, id);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            int pageCount = 4096;
            for (int attempt = 0; attempt < 8; attempt++) {
                int byteCount = checked((pageCount + 1) * IntPtr.Size);
                IntPtr buffer = Marshal.AllocHGlobal(byteCount);
                try {
                    if (!K32QueryWorkingSet(process, buffer, byteCount)) {
                        int error = Marshal.GetLastWin32Error();
                        if (error != ErrorBadLength) throw new Win32Exception(error);
                        pageCount = Math.Max(pageCount * 2, Marshal.ReadIntPtr(buffer).ToInt32() + 4096);
                        continue;
                    }
                    const long ShareableFlag = 1L << 8;
                    const int ShareCountShift = 5;
                    long multiplyMappedPages = 0;
                    int entries = Marshal.ReadIntPtr(buffer).ToInt32();
                    for (int page = 1; page <= entries; page++) {
                        long flags = Marshal.ReadIntPtr(buffer, page * IntPtr.Size).ToInt64();
                        if ((flags & ShareableFlag) != 0 && ((flags >> ShareCountShift) & 7) > 1) multiplyMappedPages++;
                    }
                    return multiplyMappedPages * Environment.SystemPageSize;
                } finally {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            throw new InvalidOperationException("The process working set grew while sampling.");
        } finally {
            CloseHandle(process);
        }
    }
}
'@

$tree = Get-CimInstance Win32_Process -Filter "Name='alirdrive.exe' OR Name='rclone-transfer-manager.exe' OR Name='msedgewebview2.exe' OR Name='rclone.exe'" -Property Name,ProcessId,ParentProcessId
$descendants = [Collections.Generic.HashSet[int]]::new()
[void]$descendants.Add($ProcessId)
do {
    $priorCount = $descendants.Count
    foreach ($node in $tree) {
        if ($descendants.Contains([int]$node.ParentProcessId)) {
            [void]$descendants.Add([int]$node.ProcessId)
        }
    }
} while ($descendants.Count -ne $priorCount)

$cpuStart = @{}
foreach ($entry in Get-Process -Id @($descendants) -ErrorAction SilentlyContinue) {
    $cpuStart[$entry.Id] = $entry.TotalProcessorTime.TotalSeconds
}
$sample = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Seconds $Seconds
$cpuElapsed = 0.0
foreach ($entry in Get-Process -Id @($descendants) -ErrorAction SilentlyContinue) {
    if ($cpuStart.ContainsKey($entry.Id)) {
        $cpuElapsed += $entry.TotalProcessorTime.TotalSeconds - $cpuStart[$entry.Id]
    }
}
$sample.Stop()

$rows = foreach ($counter in Get-CimInstance Win32_PerfFormattedData_PerfProc_Process) {
    if (!$descendants.Contains([int]$counter.IDProcess)) { continue }
    $sharedBytes = $null
    try { $sharedBytes = [RtmWorkingSet]::CountMultiplyMappedBytes([uint32]$counter.IDProcess) }
    catch { Write-Warning "Page sharing unavailable for PID $($counter.IDProcess)" }
    [PSCustomObject]@{
        Process = ($tree | Where-Object ProcessId -eq $counter.IDProcess).Name
        PID = $counter.IDProcess
        ResidentMiB = [math]::Round($counter.WorkingSet / 1MB, 1)
        PrivateResidentMiB = [math]::Round($counter.WorkingSetPrivate / 1MB, 1)
        ShareableResidentMiB = [math]::Round(($counter.WorkingSet - $counter.WorkingSetPrivate) / 1MB, 1)
        MultiplyMappedMiB = if ($null -ne $sharedBytes) { [math]::Round($sharedBytes / 1MB, 1) } else { $null }
        PrivateCommitMiB = [math]::Round($counter.PrivateBytes / 1MB, 1)
    }
}
$rows | Format-Table -AutoSize
$columns = 'ResidentMiB', 'PrivateResidentMiB', 'ShareableResidentMiB', 'MultiplyMappedMiB', 'PrivateCommitMiB'
$totals = [ordered]@{}
foreach ($column in $columns) {
    $known = @($rows | Where-Object { $null -ne $_.$column })
    $totals[$column] = if ($known.Count -eq $rows.Count) {
        [math]::Round(($known | Measure-Object -Property $column -Sum).Sum, 1)
    } else {
        'Partial sample'
    }
}
[PSCustomObject]$totals | Format-List
[PSCustomObject]@{
    SampleSeconds = [math]::Round($sample.Elapsed.TotalSeconds, 2)
    CpuSeconds = [math]::Round($cpuElapsed, 3)
    LogicalProcessors = [Environment]::ProcessorCount
    MachineCpuPercent = [math]::Round(100 * $cpuElapsed / $sample.Elapsed.TotalSeconds / [Environment]::ProcessorCount, 2)
} | Format-List
