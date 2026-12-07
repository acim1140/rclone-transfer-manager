param(
    [Parameter(Mandatory)] [string] $OriginProfile,
    [Parameter(Mandatory)] [ValidatePattern('^AlirDrive-FeatureQA-[a-f0-9]+$')] [string] $Fixture,
    [switch] $Quick,
    [switch] $LocalControl,
    [switch] $PlainVideo
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$original = (Resolve-Path -LiteralPath $OriginProfile).Path
if ((Split-Path -Parent $original) -ne (Resolve-Path -LiteralPath $env:TEMP).Path -or
    (Split-Path -Leaf $original) -notmatch '^AlirDrive-LiveQA-[a-z0-9]+$') {
    throw 'Use the authorized live QA profile under the Windows temporary directory.'
}
foreach ($port in 1420,9247,9248) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
        throw "Close the development app or test service listening on $port."
    }
}
$rclone = (Resolve-Path -LiteralPath (Join-Path $root 'src-tauri\resources\rclone\rclone.exe')).Path
$baseline = (Resolve-Path -LiteralPath (Join-Path $root 'src-tauri\target\qa-baseline-v032\alirdrive.exe')).Path
$feature = (Resolve-Path -LiteralPath (Join-Path $root 'src-tauri\target\debug\alirdrive.exe')).Path
$localRemote = Join-Path $root ('src-tauri\target\qa-preview-performance\local-' + [Guid]::NewGuid().ToString('N'))
if ($LocalControl) { New-Item -ItemType Directory -Path $localRemote -Force | Out-Null }

function Start-Qa([string]$path, [int]$port, [string]$agent) {
    $profile = Join-Path $env:TEMP ('AlirDrive-LiveQA-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $profile | Out-Null
    if ($LocalControl) {
        [IO.File]::WriteAllText((Join-Path $profile 'rclone.conf'), "[fixture-a]`ntype = alias`nremote = $localRemote`n")
    } else {
        foreach ($file in 'rclone.conf','rclone.dpapi.json','identities.dpapi.json') {
            Copy-Item -LiteralPath (Join-Path $original $file) -Destination (Join-Path $profile $file)
        }
        $header = Get-Content -LiteralPath (Join-Path $profile 'rclone.conf') -TotalCount 4
        if (!($header -match '^RCLONE_ENCRYPT_V0:')) {
            throw 'The isolated Rclone configuration must be encrypted.'
        }
    }
    @{ executable = $rclone; language = 'en' } | ConvertTo-Json -Compress |
        Set-Content -LiteralPath (Join-Path $profile 'settings.json') -Encoding UTF8
    $settingsPath = Join-Path $profile 'settings.json'
    # Windows PowerShell writes a BOM with -Encoding UTF8. Rust's JSON input is UTF-8 without it.
    [IO.File]::WriteAllText($settingsPath, ([IO.File]::ReadAllText($settingsPath)), (New-Object Text.UTF8Encoding($false)))
    $env:RTM_DEV_DATA_DIR = $profile
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $profile 'webview'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port --remote-debugging-address=127.0.0.1 --user-agent=$agent"
    $process = Start-Process -FilePath $path -WorkingDirectory (Split-Path $path) -PassThru -WindowStyle Normal
    return @{ Path = $profile; Process = $process }
}

$node = (Get-Command node).Source
$program = 'scripts/windows-feature-performance.mjs'
$server = Start-Process -FilePath $node -WorkingDirectory $root -ArgumentList @($program,'--serve') -PassThru -WindowStyle Hidden
$reference = $null
$candidate = $null
try {
    $reference = Start-Qa $baseline 9248 'AlirDrive-Baseline-QA'
    $candidate = Start-Qa $feature 9247 'AlirDrive-Feature-QA'
    $env:RTM_BASELINE_PID = [string]$reference.Process.Id
    $env:RTM_CANDIDATE_PID = [string]$candidate.Process.Id
    $env:RTM_BASELINE_PROFILE = $reference.Path
    $env:RTM_CANDIDATE_PROFILE = $candidate.Path
    $env:RTM_FEATURE_FIXTURE = $Fixture
    if ($LocalControl) { $env:RTM_PERFORMANCE_LOCAL_ROOT = $localRemote }
    if ($PlainVideo) { $env:RTM_PERFORMANCE_PLAIN_VIDEO = '1' }
    $env:RTM_PERFORMANCE_TRIALS = if ($Quick) { 'quick' } else { 'full' }
    & $node $program
    exit $LASTEXITCODE
} finally {
    foreach ($app in $reference,$candidate) {
        if (!$app) { continue }
        if (!$app.Process.HasExited) { [void]$app.Process.CloseMainWindow() }
        if (!$app.Process.WaitForExit(5000)) { continue }
        # Remove only the credential copies generated for these two closed QA instances.
        if ($app.Path -ne $original -and (Split-Path -Parent $app.Path) -eq (Resolve-Path -LiteralPath $env:TEMP).Path -and
            (Split-Path -Leaf $app.Path) -match '^AlirDrive-LiveQA-[a-f0-9]{32}$') {
            foreach ($file in 'rclone.conf','rclone.dpapi.json','identities.dpapi.json') {
                $copy = Join-Path $app.Path $file
                if (Test-Path -LiteralPath $copy -PathType Leaf) { Remove-Item -LiteralPath $copy }
            }
        }
    }
    if (!$server.HasExited) { Stop-Process -InputObject $server }
}
