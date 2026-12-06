$ErrorActionPreference = 'Stop'
$version = '1.76.0'
$architecture = switch ($env:TAURI_ENV_ARCH) {
    'aarch64' { 'arm64' }
    'x86_64' { 'amd64' }
    '' {
        if (($env:PROCESSOR_ARCHITECTURE + $env:PROCESSOR_ARCHITEW6432) -match 'ARM64') { 'arm64' }
        else { 'amd64' }
    }
    default { throw "Unsupported Windows architecture: $env:TAURI_ENV_ARCH" }
}
$sha256 = @{
    'amd64' = '8b4fd2737ade4e70c057ef4a49deb7cffe94b0fb9d7587c189d149823f21a1dc'
    'arm64' = 'c406c8a69a5a408e50624aa990fbb0a6266b3a4e83782a94de3cb96f50f86f10'
}[$architecture]
$root = Split-Path -Parent $PSScriptRoot
$package = "rclone-v$version-windows-$architecture"
$cache = Join-Path $root 'src-tauri/target/rclone-downloads'
$destination = Join-Path $root 'src-tauri/resources/rclone'
$archive = Join-Path $cache "$package.zip"
New-Item -ItemType Directory -Force $cache, $destination | Out-Null
if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive).Hash -ne $sha256) {
    $temporary = "$archive.download"
    Invoke-WebRequest -UseBasicParsing -Uri "https://downloads.rclone.org/v$version/$package.zip" -OutFile $temporary
    if ((Get-FileHash -LiteralPath $temporary).Hash -ne $sha256) {
        throw "Rclone archive SHA-256 mismatch for $package"
    }
    Move-Item -Force -LiteralPath $temporary -Destination $archive
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($file in 'rclone.exe', 'README.txt', 'git-log.txt') {
        $entry = $zip.GetEntry("$package/$file")
        if ($null -eq $entry) { throw "Rclone archive is missing $file" }
        $output = Join-Path $destination $file
        if ((Test-Path -LiteralPath $output) -and (Get-Item -LiteralPath $output).Length -eq $entry.Length) {
            $stream = $entry.Open()
            try { $expected = (Get-FileHash -InputStream $stream).Hash }
            finally { $stream.Dispose() }
            if ((Get-FileHash -LiteralPath $output).Hash -eq $expected) { continue }
        }
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $output, $true)
    }
} finally {
    $zip.Dispose()
}
Write-Host "Prepared $package"
node (Join-Path $PSScriptRoot 'collect-licenses.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare third-party attribution' }
