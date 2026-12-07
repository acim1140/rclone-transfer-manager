param(
    [Parameter(Mandatory = $true)] [ValidateSet('cli','app','verify','inspect')] [string] $Mode,
    [string] $Profile,
    [string] $Executable,
    [string] $Remote,
    [string] $Source,
    [string] $Destination,
    [string] $RunName,
    [string] $StopFile,
    [int] $Chunk = 32,
    [int] $Files = 4,
    [int] $AppPid,
    [int] $ExpectedBandwidth,
    [switch] $ActivateQaWindow,
    [switch] $AuditWorker,
    [switch] $Directory,
    [switch] $InspectFile
)

$ErrorActionPreference = 'Stop'
trap {
    [Console]::Error.WriteLine("Probe error at line {0} ({1}).", $_.InvocationInfo.ScriptLineNumber, $_.Exception.GetType().Name)
    $cause = $_.Exception
    while ($cause) {
        if ($cause -is [ComponentModel.Win32Exception]) { [Console]::Error.WriteLine("Win32 status {0}.", $cause.NativeErrorCode); break }
        $cause = $cause.InnerException
    }
    exit 1
}
$watch = [Diagnostics.Stopwatch]::StartNew()
$peakEngine = 0L
$peakResident = 0L
$peakTree = 0L
$effectiveChunk = $null
$qaWindowActivated = $null
$workerOptions = $null
$workerPriority = $null
$peerConnections = 0

if ($Mode -eq 'app') {
    if ((Get-Process -Id $AppPid).Name -ne 'alirdrive' -or $RunName -notmatch '^AlirDrive-UploadQA-[a-f0-9]+/' -or
        !(Split-Path -Leaf $StopFile).EndsWith('.probe-stop')) {
        throw 'Only a named upload benchmark is supported.'
    }
    if ($ActivateQaWindow) {
        $shell = New-Object -ComObject WScript.Shell
        $qaWindowActivated = [bool]$shell.AppActivate($AppPid)
        for ($attempt = 0; !$qaWindowActivated -and $attempt -lt 3; $attempt++) {
            Start-Sleep -Milliseconds 150
            $qaWindowActivated = [bool]$shell.AppActivate($AppPid)
        }
    }
    $firstCpu = @{}
    $lastCpu = @{}
    $engineIds = @{}
    $ready = $false
    function Sample-App {
        $children = @(Get-CimInstance Win32_Process -Filter "Name='rclone.exe' OR Name='msedgewebview2.exe'")
        $pids = @($AppPid)
        do {
            $lastCount = $pids.Count
            $pids += @($children | Where-Object { $_.ParentProcessId -in $pids -and $_.ProcessId -notin $pids } | ForEach-Object ProcessId)
        } while ($pids.Count -gt $lastCount)
        $workers = @($children | Where-Object {
            $_.ParentProcessId -eq $AppPid -and $_.Name -eq 'rclone.exe' -and
            $_.CommandLine -like "*$RunName*" -and $_.CommandLine -like '*--use-json-log*'
        })
        $workerIds = @($workers | ForEach-Object ProcessId)
        foreach ($worker in $workers) {
            if ($AuditWorker -and $null -eq $script:workerOptions) {
                if ($worker.CommandLine -notmatch ' (?<flags>--contimeout .*?) -- ') { throw 'Could not isolate benchmark flags.' }
                $script:workerOptions = (($Matches.flags -replace '"','') -replace '\s+',' ').Trim()
                $script:workerPriority = [string](Get-Process -Id $worker.ProcessId -ErrorAction Stop).PriorityClass
                $script:peerConnections = @(Get-NetTCPConnection -OwningProcess $worker.ProcessId -State Established -ErrorAction SilentlyContinue).Count
            }
            if ($worker.CommandLine -match '--drive-chunk-size "?(\d+)M\b') {
                $script:effectiveChunk = [int]$Matches[1]
            }
            if ($ExpectedBandwidth -gt 0) {
                if ($worker.CommandLine -notmatch ('--bwlimit\s+"?' + $ExpectedBandwidth + 'k\b')) {
                    throw 'The local comparison did not use the same explicit bandwidth cap.'
                }
            } elseif ($worker.CommandLine -match '--bwlimit(?:-file)?(?:\s|=)') {
                throw 'The application passed a bandwidth cap during an unlimited benchmark.'
            }
        }
        $tree = 0L
        $engine = 0L
        $resident = 0L
        foreach ($entry in Get-Process -Id $pids -ErrorAction SilentlyContinue) {
            $isWorker = $entry.Id -in $workerIds
            if (!$isWorker -and $entry.Name -eq 'rclone') { continue }
            $tree += $entry.PrivateMemorySize64
            if ($isWorker) {
                $engine += $entry.PrivateMemorySize64
                $resident += $entry.WorkingSet64
            }
            $cpu = $entry.TotalProcessorTime.TotalSeconds
            if (!$firstCpu.ContainsKey($entry.Id)) {
                $firstCpu[$entry.Id] = if ($ready) { 0.0 } else { $cpu }
            }
            $lastCpu[$entry.Id] = $cpu
            if ($isWorker) { $engineIds[$entry.Id] = $true }
        }
        $script:peakTree = [Math]::Max($script:peakTree, $tree)
        $script:peakEngine = [Math]::Max($script:peakEngine, $engine)
        $script:peakResident = [Math]::Max($script:peakResident, $resident)
    }
    Sample-App
    $ready = $true
    Write-Output 'READY'
    while (!(Test-Path -LiteralPath $StopFile) -and $watch.Elapsed.TotalMinutes -lt 20) {
        Sample-App
        Start-Sleep -Milliseconds 350
    }
    Sample-App
    $cpuSeconds = 0.0
    $engineCpu = 0.0
    foreach ($pidKey in $lastCpu.Keys) {
        $delta = $lastCpu[$pidKey] - $firstCpu[$pidKey]
        $cpuSeconds += $delta
        if ($engineIds.ContainsKey($pidKey)) { $engineCpu += $delta }
    }
} else {
    $root = (Resolve-Path -LiteralPath $Profile).Path
    if ((Split-Path -Parent $root) -ne (Resolve-Path -LiteralPath $env:TEMP).Path -or
        (Split-Path -Leaf $root) -notmatch '^AlirDrive-LiveQA-[a-z0-9]+$' -or $Remote -notmatch '^gdrive-[a-z0-9_-]+$' -or
        $Chunk -notin 8,16,32,64,128,256 -or $Files -notin 1,2,4,8,16) {
        throw 'The CLI probe requires an isolated Google QA profile and a supported benchmark setting.'
    }
    Add-Type -AssemblyName System.Security
    $protected = [byte[]](Get-Content -Raw -LiteralPath (Join-Path $root 'rclone.dpapi.json') | ConvertFrom-Json)
    $password = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = (Resolve-Path -LiteralPath $Executable).ProviderPath -replace '^\\\\\?\\',''
    $info.WorkingDirectory = Split-Path -Parent $info.FileName
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardOutput = $true
    foreach ($key in @($info.EnvironmentVariables.Keys)) {
        if ($key -like 'RCLONE_*') { $info.EnvironmentVariables.Remove($key) }
    }
    $info.EnvironmentVariables['RCLONE_CONFIG_PASS'] = [Text.Encoding]::UTF8.GetString($password)
    [Array]::Clear($password, 0, $password.Length)
    $arguments = @('--config', (Join-Path $root 'rclone.conf'), '--contimeout', '30s', '--timeout', '60s', '--ask-password=false')
    if ($Mode -eq 'verify') {
        $arguments += @('backend','get',($Remote + ':'),'--drive-chunk-size',("$($Chunk)M"),'-o','chunk_size')
    } else {
        if ($Destination -notmatch '^AlirDrive-UploadQA-[a-f0-9]+/[a-zA-Z0-9./-]+$' -or $Destination -match '\.\.') {
            throw 'The CLI cannot upload outside the benchmark folder.'
        }
        if ($Mode -eq 'inspect') {
            if ($InspectFile) {
                $arguments += @('lsjson','--stat','--hash','--hash-type','MD5','--',($Remote + ':' + $Destination))
            } else {
                $arguments += @('lsjson','--recursive','--files-only','--hash','--hash-type','MD5','--',($Remote + ':' + $Destination))
            }
        } else {
            $operation = if ($Directory) { 'copy' } else { 'copyto' }
            $arguments += @($operation,'--use-json-log','--log-level','INFO','--stats','1s','--stats-log-level','INFO',
                '--transfers',"$Files",'--checkers','4','--retries','3','--low-level-retries','3','--drive-chunk-size',("$($Chunk)M"))
            if ($Directory) { $arguments += '--create-empty-src-dirs' }
            $arguments += @('--ignore-existing','--',(Resolve-Path -LiteralPath $Source).Path,($Remote + ':' + $Destination))
        }
    }
    if ($arguments -match '[\r\n"]') { throw 'An invalid CLI probe argument was supplied.' }
    $info.Arguments = ($arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $info
    $started = $false
    try {
        $startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $watch.Restart()
        $started = $process.Start()
        $errors = $process.StandardError.ReadToEndAsync()
        $output = $process.StandardOutput.ReadToEndAsync()
        while (!$process.WaitForExit(200)) {
            if ($watch.Elapsed.TotalMinutes -gt 18) { throw 'The Rclone QA upload timed out.' }
            $process.Refresh()
            try {
                $peakEngine = [Math]::Max($peakEngine, $process.PrivateMemorySize64)
                $peakResident = [Math]::Max($peakResident, $process.WorkingSet64)
            } catch [InvalidOperationException] {}
        }
        $watch.Stop()
        if ($process.ExitCode -ne 0) {
            throw "Rclone QA exited with code $($process.ExitCode). Raw output was kept off the log."
        }
        $cpuSeconds = $process.TotalProcessorTime.TotalSeconds
        $engineCpu = $cpuSeconds
        $peakTree = $peakEngine
        $stdout = $output.GetAwaiter().GetResult()
        $stderr = $errors.GetAwaiter().GetResult()
        if ($Mode -eq 'verify') {
            $size = ($stdout | ConvertFrom-Json).chunk_size
            if ([string]$size -notin @("$($Chunk * 1MB)", "$($Chunk)Mi", "$($Chunk)M", "$($Chunk)MiB")) {
                throw 'The effective Drive chunk size differed from the requested size.'
            }
            @{ effectiveChunkMiB = $Chunk } | ConvertTo-Json -Compress
            exit 0
        }
        if ($Mode -eq 'inspect') {
            [Console]::Out.WriteLine($stdout)
            exit 0
        }
        $messages = @($stderr -split '\r?\n' | Where-Object { $_.StartsWith('{') } | ForEach-Object { $_ | ConvertFrom-Json })
        $samples = @($messages | Where-Object stats | ForEach-Object stats)
        $retries = @($messages | Where-Object { $_.msg -match '(?i)attempt \d+/\d+ failed|retrying' }).Count
    } finally {
        if ($started -and !$process.HasExited) { $process.Kill() }
        $process.Dispose()
    }
}

@{
    elapsedSeconds = $watch.Elapsed.TotalSeconds
    cpuSeconds = $cpuSeconds
    engineCpuSeconds = $engineCpu
    peakEnginePrivateMiB = $peakEngine / 1MB
    peakEngineWorkingSetMiB = $peakResident / 1MB
    peakTreePrivateMiB = $peakTree / 1MB
    observedChunkMiB = $effectiveChunk
    qaWindowActivated = $qaWindowActivated
    workerOptions = $workerOptions
    workerPriority = $workerPriority
    peerConnections = $peerConnections
    startedAt = $startedAt
    retries = $retries
    samples = if ($Mode -eq 'cli') {
        @($samples | Select-Object bytes,totalBytes,speed,elapsedTime,transferTime,transfers,errors,retryError)
    } else { @() }
} | ConvertTo-Json -Depth 4 -Compress
