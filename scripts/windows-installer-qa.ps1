param([switch] $UseInstalledLegacy, [switch] $KeepTestInstalls)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$automation = [Windows.Automation.AutomationElement]
$tree = [Windows.Automation.TreeScope]
$continuous = [Windows.Automation.Condition]::TrueCondition
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$bundles = Join-Path $repo 'src-tauri\target\release\bundle\nsis'
$target = (Resolve-Path -LiteralPath (Join-Path $repo 'src-tauri\target')).Path
$root = Join-Path $target ('qa-nsis-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))
$reg = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
$candidateVersion = (Get-Content -LiteralPath (Join-Path $repo 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version
$entries = @(
    @{ Name = 'Rclone Transfer Manager'; Version = '0.3.1'; Binary = 'rclone-transfer-manager.exe'; Directory = (Join-Path $root 'legacy') },
    @{ Name = 'AlirDrive'; Version = $candidateVersion; Binary = 'alirdrive.exe'; Directory = (Join-Path $root 'alirdrive') }
)
$existingLegacy = $null
foreach ($entry in $entries) {
    $key = Join-Path $reg $entry.Name
    if (!(Test-Path -LiteralPath $key)) { continue }
    if ($UseInstalledLegacy -and $entry.Name -eq 'Rclone Transfer Manager') {
        $legacy = Get-ItemProperty -LiteralPath $key
        $directory = ([string]$legacy.InstallLocation).Trim('"')
        $program = Join-Path $directory $entry.Binary
        if ($legacy.DisplayVersion -ne '0.3.1' -or !(Test-Path -LiteralPath $program -PathType Leaf)) {
            throw 'The existing legacy registration is not a usable v0.3.1 installation.'
        }
        $existingLegacy = @{
            Registry = $key
            Program = $program
            Location = $legacy.InstallLocation
            Hash = (Get-FileHash -LiteralPath $program -Algorithm SHA256).Hash
        }
    } else {
        throw 'An existing installation occupies a required Programs entry. Use a disposable Windows account.'
    }
}
if (Get-Process -Name alirdrive,rclone-transfer-manager -ErrorAction SilentlyContinue) {
    throw 'Close existing application windows before running the isolated installer test.'
}
if ($root -match '[\r\n"]') { throw 'Invalid installer test path.' }

$appData = Join-Path $env:LOCALAPPDATA 'io.github.acim1140.rclonetransfermanager'
$legacyConfig = Join-Path $env:APPDATA 'rclone\rclone.conf'
function Get-ProfileFingerprints {
    $files = [ordered]@{}
    foreach ($name in 'settings.json','transfers.json','rclone.conf','rclone.dpapi.json','identities.dpapi.json') {
        $files[$name] = Join-Path $appData $name
    }
    $files['legacy Rclone config'] = $legacyConfig
    if (Test-Path -LiteralPath $files['settings.json'] -PathType Leaf) {
        $settings = Get-Content -LiteralPath $files['settings.json'] -Raw | ConvertFrom-Json
        if ($settings.configPath -and [IO.Path]::IsPathRooted($settings.configPath)) {
            $files['selected Rclone config'] = $settings.configPath
        }
    }
    $result = [ordered]@{}
    foreach ($name in $files.Keys) {
        $path = $files[$name]
        $result[$name] = if (Test-Path -LiteralPath $path -PathType Leaf) {
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        } else { $null }
    }
    return $result
}

function Invoke-WizardPage($process, $entry) {
    $process.Refresh()
    $handle = $process.MainWindowHandle
    if ($handle -eq [IntPtr]::Zero) { return }
    $window = $automation::FromHandle($handle)
    $controls = $window.FindAll($tree::Descendants, $continuous)
    $next = $controls | Where-Object {
        $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and
        $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
        $_.Current.Name.Replace('&','') -match '^(Next\b|I Agree\b|Install$|Finish$|Berikutnya\b|Pasang$|Selesai$)'
    } | Select-Object -First 1
    if (!$next) { return }
    $label = $next.Current.Name.Replace('&','')
    if ($label -match '^(Next\b|Berikutnya\b|Install$|Pasang$)' -and !(Test-Path -LiteralPath (Join-Path $reg $entry.Name))) {
        $directory = $controls | Where-Object {
            $_.Current.ControlType -eq [Windows.Automation.ControlType]::Edit -and
            !$_.Current.IsOffscreen -and $_.Current.IsEnabled -and
            $_.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -match '^[A-Za-z]:\'
        } | Select-Object -First 1
        if ($directory) {
            $value = $directory.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
            if ($value.Current.Value -ne $entry.Directory) { $value.SetValue($entry.Directory) }
            if ($value.Current.Value -ne $entry.Directory) { throw 'The wizard rejected the isolated installation directory.' }
            $entry.ConfirmedDirectory = $true
        }
        if ($label -match '^(Install|Pasang)$' -and !$entry.ConfirmedDirectory) {
            throw 'The wizard did not expose the installation directory before writing files.'
        }
    }
    if ($label -match '^(Finish|Selesai)$') {
        $checkboxes = @($controls | Where-Object {
            $_.Current.ControlType -eq [Windows.Automation.ControlType]::CheckBox -and
            $_.Current.IsEnabled -and !$_.Current.IsOffscreen
        })
        if ($checkboxes.Count -eq 0) { throw 'The final page did not expose its run and shortcut options.' }
        foreach ($checkbox in $checkboxes) {
            $toggle = $checkbox.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
            if ($toggle.Current.ToggleState -eq [Windows.Automation.ToggleState]::On) {
                $toggle.Toggle()
                $deadline = [DateTime]::UtcNow.AddSeconds(3)
                while ($toggle.Current.ToggleState -ne [Windows.Automation.ToggleState]::Off -and
                    [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
                if ($toggle.Current.ToggleState -ne [Windows.Automation.ToggleState]::Off) {
                    throw 'The wizard did not clear its finish options.'
                }
            }
        }
    }
    $next.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Install-QA($entry) {
    $entry.ConfirmedDirectory = $false
    $installer = Join-Path $bundles ($entry.Name + '_' + $entry.Version + '_x64-setup.exe')
    if (!(Test-Path -LiteralPath $installer -PathType Leaf)) { throw "Installer unavailable: $($entry.Name)" }
    if (Test-Path -LiteralPath $entry.Directory) { throw 'Expected an unused program directory.' }
    $process = Start-Process -FilePath $installer -ArgumentList ("/D=" + $entry.Directory) -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(100)
    while (!$process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        try { Invoke-WizardPage $process $entry }
        catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 350
    }
    if (!$process.HasExited) {
        $null = $process.CloseMainWindow()
        throw "The interactive wizard timed out: $($entry.Name)"
    }
    $record = Get-ItemProperty -LiteralPath (Join-Path $reg $entry.Name) -ErrorAction Stop
    if ($process.ExitCode -ne 0 -or $record.InstallLocation.Trim('"') -ne $entry.Directory -or
        !(Test-Path -LiteralPath (Join-Path $entry.Directory $entry.Binary) -PathType Leaf)) {
        throw "The wizard did not install the expected QA program: $($entry.Name)"
    }
    if ($entry.Name -eq 'AlirDrive') {
        $rclone = Join-Path $entry.Directory 'rclone\rclone.exe'
        if (!(Test-Path -LiteralPath $rclone -PathType Leaf)) { throw 'The installed Rclone executable was missing.' }
        $version = @(& $rclone version)
        if ($LASTEXITCODE -ne 0 -or $version[0] -ne 'rclone v1.76.0') { throw 'Unexpected installed Rclone version.' }
    }
    # The installer can start the app after exiting, so verify finish before
    # recording the profile check or starting cleanup.
    Start-Sleep -Milliseconds 1500
    if (Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($entry.Binary)) -ErrorAction SilentlyContinue) {
        throw 'The installed app started from the wizard. Close it before rerunning the profile check.'
    }
    Write-Output "PASS $($entry.Name) interactive NSIS wizard into an empty program directory."
}

function Uninstall-QA($entry) {
    $key = Join-Path $reg $entry.Name
    if (!(Test-Path -LiteralPath $key)) { return }
    $record = Get-ItemProperty -LiteralPath $key
    $location = $record.InstallLocation.Trim('"')
    if ($location -ne $entry.Directory -or !$location.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Uninstaller location is outside the disposable QA installation.'
    }
    $uninstaller = Join-Path $location 'uninstall.exe'
    if ($record.UninstallString.Trim('"') -ne $uninstaller -or !(Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        throw 'The registry does not point at the expected QA uninstaller.'
    }
    $process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -WindowStyle Hidden -PassThru
    $null = $process.WaitForExit(10000)
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ((Test-Path -LiteralPath $key) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
    if (Test-Path -LiteralPath $key) { throw 'The disposable installer registration could not be removed.' }
}

$before = Get-ProfileFingerprints
function Assert-ProfileFingerprints($phase) {
    $current = Get-ProfileFingerprints
    $changed = @($before.Keys | Where-Object { $before[$_] -ne $current[$_] })
    if ($changed.Count -gt 0) { throw "Local data changed $phase at $($changed -join ', ')." }
}
$testInstalls = @($entries | Where-Object { !$existingLegacy -or $_.Name -ne 'Rclone Transfer Manager' })
try {
    if ($existingLegacy) { Write-Output 'Found the existing Rclone Transfer Manager v0.3.1 installation.' }
    foreach ($entry in $testInstalls) { Install-QA $entry }
    Assert-ProfileFingerprints 'after the wizard'
    Write-Output 'PASS the AlirDrive wizard installed alongside the legacy program with identical existing profile files.'
} finally {
    if (!$KeepTestInstalls) {
        foreach ($entry in $testInstalls) { Uninstall-QA $entry }
    }
}
Assert-ProfileFingerprints 'after QA cleanup'
if ($existingLegacy) {
    $legacy = Get-ItemProperty -LiteralPath $existingLegacy.Registry
    if ($legacy.InstallLocation -ne $existingLegacy.Location -or
        (Get-FileHash -LiteralPath $existingLegacy.Program -Algorithm SHA256).Hash -ne $existingLegacy.Hash) {
        throw 'The existing legacy installation changed during the QA run.'
    }
    Write-Output 'PASS the existing legacy program and Programs entry were preserved.'
}
if (!$KeepTestInstalls) { Write-Output 'PASS cleanup removed only the disposable program registrations and preserved the profile.' }
