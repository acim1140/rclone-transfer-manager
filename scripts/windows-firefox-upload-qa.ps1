param(
    [Parameter(Mandatory)] [int] $ProcessId,
    [Parameter(Mandatory)] [string] $StopFile
)

$ErrorActionPreference = 'Stop'
$profile = Join-Path (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path 'src-tauri\target\qa-drive-web-v032'
$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId"
if ($owner.Name -ne 'firefox.exe' -or $owner.CommandLine -notlike "*$profile*" -or
    !(Split-Path -Leaf $StopFile).EndsWith('.probe-stop')) {
    throw 'This probe requires the isolated Firefox QA process.'
}
$initialCpu = @{}
foreach ($process in Get-Process -Name firefox) { $initialCpu[$process.Id] = $process.TotalProcessorTime.TotalSeconds }
$usage = @{}
$private = 0L
$workingSet = 0L

function Sample {
    $processIds = @($ProcessId)
    $tree = @(Get-CimInstance Win32_Process -Filter "Name='firefox.exe'")
    do {
        $count = $processIds.Count
        $processIds += @($tree | Where-Object {
            $_.ParentProcessId -in $processIds -and $_.ProcessId -notin $processIds
        } | ForEach-Object ProcessId)
    } while ($count -lt $processIds.Count)
    $memory = 0L
    $resident = 0L
    foreach ($process in Get-Process -Id $processIds -ErrorAction SilentlyContinue) {
        $usage[$process.Id] = $process.TotalProcessorTime.TotalSeconds - [double]$initialCpu[$process.Id]
        $memory += $process.PrivateMemorySize64
        $resident += $process.WorkingSet64
    }
    $script:private = [Math]::Max($script:private, $memory)
    $script:workingSet = [Math]::Max($script:workingSet, $resident)
}

Sample
Write-Output 'READY'
$clock = [Diagnostics.Stopwatch]::StartNew()
while (!(Test-Path -LiteralPath $StopFile) -and $clock.Elapsed.TotalMinutes -lt 16) {
    Start-Sleep -Milliseconds 350
    Sample
}
@{
    cpuSeconds = ($usage.Values | Measure-Object -Sum).Sum
    peakTreePrivateMiB = $private / 1MB
    peakBrowserWorkingSetMiB = $workingSet / 1MB
} | ConvertTo-Json -Compress
