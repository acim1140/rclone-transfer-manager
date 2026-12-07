param(
    [Parameter(Mandatory)] [string] $OriginProfile,
    [ValidateSet('pilot','paired','isolation')] [string] $Phase = 'paired',
    [ValidateSet('all','remaining','video','large','small')] [string] $Workload = 'all',
    [ValidateRange(1,20)] [int] $Rounds = 10,
    [ValidateRange(1,128)] [int] $LargePaddingMiB = 40,
    [switch] $ShareQaQuota,
    [ValidatePattern('^AlirDrive-UploadQA-[a-f0-9]{12}$')] [string] $Resume
)

$ErrorActionPreference = 'Stop'
$temp = (Resolve-Path -LiteralPath $env:TEMP).Path
$origin = (Resolve-Path -LiteralPath $OriginProfile).Path
if ((Split-Path -Parent $origin) -ne $temp -or (Split-Path -Leaf $origin) -notmatch '^AlirDrive-LiveQA-[a-z0-9]+$') {
    throw 'Use the designated live QA profile in the temporary directory.'
}
if ($Phase -eq 'paired' -and ($Rounds -lt 10 -or $Rounds % 2 -ne 0)) { throw 'Paired benchmarks require at least ten rounds and both orders equally.' }
if (Get-NetTCPConnection -LocalPort 9247 -State Listen -ErrorAction SilentlyContinue) { throw 'The QA browser debug port is already in use.' }
$profile = Join-Path $env:LOCALAPPDATA 'io.github.acim1140.rclonetransfermanager.featureqa'
$cli = Join-Path $temp ('AlirDrive-LiveQA-' + [Guid]::NewGuid().ToString('N'))
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../src-tauri/target/qa-transfer-first')).Path
$names = 'rclone.conf','rclone.dpapi.json','identities.dpapi.json'
foreach ($file in $names) {
    if (Test-Path -LiteralPath (Join-Path $profile $file)) { throw 'Another QA session owns the packaged profile.' }
}

try {
    New-Item -ItemType Directory -Path $profile,$cli -Force | Out-Null
    foreach ($file in $names) {
        Copy-Item -LiteralPath (Join-Path $origin $file) -Destination (Join-Path $profile $file)
        Copy-Item -LiteralPath (Join-Path $origin $file) -Destination (Join-Path $cli $file)
    }
    $configHash = (Get-FileHash -LiteralPath (Join-Path $profile 'rclone.conf') -Algorithm SHA256).Hash
    if ($configHash -ne (Get-FileHash -LiteralPath (Join-Path $cli 'rclone.conf') -Algorithm SHA256).Hash) { throw 'The encrypted seeds differ.' }
    $env:RTM_PAIRS_PROFILE = $profile
    $env:RTM_PAIRS_CLI = $cli
    $env:RTM_PAIRS_ORIGIN = $origin
    $env:RTM_PAIRS_ROOT = $root
    $env:RTM_PAIRS_PHASE = $Phase
    $env:RTM_PAIRS_WORKLOAD = $Workload
    $env:RTM_PAIRS_ROUNDS = [string]$Rounds
    $env:RTM_PAIRS_PADDING = [string]$LargePaddingMiB
    $env:RTM_PAIRS_SHARE_QUOTA = [string]([int]$ShareQaQuota.IsPresent)
    $env:RTM_PAIRS_RESUME = $Resume
    & node (Join-Path $PSScriptRoot 'windows-release-performance.mjs')
    $result = $LASTEXITCODE
} finally {
    foreach ($directory in $profile,$cli) {
        if ($directory -eq $origin) { continue }
        foreach ($file in $names) {
            $copy = Join-Path $directory $file
            if (Test-Path -LiteralPath $copy -PathType Leaf) { Remove-Item -LiteralPath $copy }
        }
    }
}
exit $result
