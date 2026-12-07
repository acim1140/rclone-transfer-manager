param([switch] $UseInstalledLegacy, [switch] $KeepTestInstalls, [string] $FeatureQaOrigin)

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
if ($FeatureQaOrigin) {
    $seed = (Resolve-Path -LiteralPath $FeatureQaOrigin).Path
    if ((Split-Path -Parent $seed) -ne (Resolve-Path -LiteralPath $env:TEMP).Path -or
        (Split-Path -Leaf $seed) -notmatch '^AlirDrive-LiveQA-[a-z0-9]+$') { throw 'Use the designated isolated QA profile.' }
    $paired = Join-Path $target 'qa-transfer-first'
    $qaName = 'AlirDrive Feature QA'
    $qaSetup = $qaName + '_' + $candidateVersion + '_x64-setup.exe'
    $qaInstall = Join-Path $root 'feature'
    $entries = @(
        @{ Name = $qaName; Version = $candidateVersion; Binary = 'alirdrive.exe'; Directory = $qaInstall; Installer = (Join-Path $paired ('baseline\' + $qaSetup)) },
        @{ Name = $qaName; Version = $candidateVersion; Binary = 'alirdrive.exe'; Directory = $qaInstall; Installer = (Join-Path $paired ('candidate\' + $qaSetup)); IsUpgrade = $true }
    )
}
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
$openApps = @(Get-Process -Name alirdrive,rclone-transfer-manager -ErrorAction SilentlyContinue)
if ($FeatureQaOrigin) {
    $openApps = @($openApps | Where-Object { $_.Path -like "$paired\*" -or $_.MainWindowTitle -eq $qaName })
    if (Get-NetTCPConnection -LocalPort 9247 -State Listen -ErrorAction SilentlyContinue) {
        throw 'Another session owns the packaged QA DevTools port.'
    }
}
if ($openApps) {
    throw 'Close existing application windows before running the isolated installer test.'
}
if ($root -match '[\r\n"]') { throw 'Invalid installer test path.' }

$appData = Join-Path $env:LOCALAPPDATA 'io.github.acim1140.rclonetransfermanager'
if ($FeatureQaOrigin) { $appData += '.featureqa' }
$legacyConfig = Join-Path $env:APPDATA 'rclone\rclone.conf'
function Get-ProfileFingerprints {
    $files = [ordered]@{}
    foreach ($name in 'settings.json','transfers.json','rclone.conf','rclone.dpapi.json','identities.dpapi.json') {
        $files[$name] = Join-Path $appData $name
    }
    if (!$FeatureQaOrigin) { $files['legacy Rclone config'] = $legacyConfig }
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
    if ($entry.IsUpgrade) {
        $reinstall = $controls | Where-Object {
            $_.Current.ControlType -eq [Windows.Automation.ControlType]::RadioButton -and
            !$_.Current.IsOffscreen -and $_.Current.Name -match 'Add/Reinstall components|Pasang ulang'
        } | Select-Object -First 1
        if ($reinstall) {
            $choice = $reinstall.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
            if (!$choice.Current.IsSelected) { $choice.Select() }
            if (!$choice.Current.IsSelected) { throw 'The wizard did not select reinstall.' }
            $entry.ConfirmedReinstall = $true
        }
    }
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
    $installer = if ($entry.Installer) { $entry.Installer } else { Join-Path $bundles ($entry.Name + '_' + $entry.Version + '_x64-setup.exe') }
    if (!(Test-Path -LiteralPath $installer -PathType Leaf)) { throw "Installer unavailable: $($entry.Name)" }
    if ($entry.IsUpgrade) {
        $previous = Get-ItemProperty -LiteralPath (Join-Path $reg $entry.Name)
        if ($previous.InstallLocation.Trim('"') -ne $entry.Directory) { throw 'The prior registration is outside this QA installation.' }
    } elseif (Test-Path -LiteralPath $entry.Directory) { throw 'Expected an unused program directory.' }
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
    if ($entry.Name -like 'AlirDrive*') {
        $rclone = Join-Path $entry.Directory 'rclone\rclone.exe'
        if (!(Test-Path -LiteralPath $rclone -PathType Leaf)) { throw 'The installed Rclone executable was missing.' }
        $version = @(& $rclone version)
        if ($LASTEXITCODE -ne 0 -or $version[0] -ne 'rclone v1.76.0') { throw 'Unexpected installed Rclone version.' }
    }
    # The installer can start the app after exiting, so verify finish before
    # recording the profile check or starting cleanup.
    Start-Sleep -Milliseconds 1500
    $startedApps = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($entry.Binary)) -ErrorAction SilentlyContinue)
    if ($FeatureQaOrigin) {
        $startedApps = @($startedApps | Where-Object Path -eq (Join-Path $entry.Directory $entry.Binary))
        foreach ($instance in $startedApps) {
            if (!$instance.HasExited) { [void]$instance.CloseMainWindow() }
            if (!$instance.WaitForExit(7000)) { throw 'The disposable QA app launched by the wizard did not close.' }
        }
        $startedApps = @($startedApps | Where-Object { !$_.HasExited })
    }
    if ($startedApps) {
        throw 'The installed app started from the wizard. Close it before rerunning the profile check.'
    }
    if ($entry.IsUpgrade) {
        Write-Output 'PASS same-version NSIS wizard finished in the existing QA installation directory.'
        if ($entry.ConfirmedReinstall) { Write-Output 'Observed the Add/Reinstall maintenance option.' }
    }
    else { Write-Output "PASS $($entry.Name) interactive NSIS wizard into an empty program directory." }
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
if ($FeatureQaOrigin) {
    $credentialFiles = 'rclone.conf','rclone.dpapi.json','identities.dpapi.json'
    foreach ($name in $credentialFiles) {
        if (Test-Path -LiteralPath (Join-Path $appData $name)) { throw 'A packaged test still owns the QA profile.' }
    }
    try {
        $sevenZip = (Resolve-Path -LiteralPath (Join-Path $target 'qa-nsis-inspection/tools/Files/7-Zip/7z.exe')).Path
        $payloads = foreach ($side in 'baseline','candidate') {
            $entry = $entries[[int]($side -eq 'candidate')]
            $destination = Join-Path $root ('payload-' + $side)
            & $sevenZip x $entry.Installer "-o$destination" '-y' 'alirdrive.exe' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Could not verify the NSIS executable payload.' }
            (Get-FileHash -LiteralPath (Join-Path $destination 'alirdrive.exe')).Hash
        }
        if ($payloads[0] -eq $payloads[1]) { throw 'The two NSIS executables unexpectedly match.' }
        Install-QA $entries[0]
        Assert-ProfileFingerprints 'after clean installation'
        $exe = Join-Path $entries[0].Directory 'alirdrive.exe'
        if ((Get-FileHash -LiteralPath $exe).Hash -ne $payloads[0]) { throw 'Installed baseline executable did not match the NSIS payload.' }
        foreach ($name in $credentialFiles) { Copy-Item -LiteralPath (Join-Path $seed $name) -Destination (Join-Path $appData $name) }
        if (!(Test-Path -LiteralPath (Join-Path $appData 'settings.json')) -or !(Test-Path -LiteralPath (Join-Path $appData 'transfers.json'))) {
            throw 'Run the release benchmark first to generate QA settings and history.'
        }
        $before = Get-ProfileFingerprints
        Install-QA $entries[1]
        Assert-ProfileFingerprints 'after the same-version wizard'
        if ((Get-FileHash -LiteralPath $exe).Hash -ne $payloads[1]) { throw 'Installed candidate executable did not match the NSIS payload.' }
        Write-Output 'PASS encrypted account configuration, settings and transfer history survived byte for byte.'
        $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'webview'
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9247 --remote-debugging-address=127.0.0.1'
        $installedApp = Start-Process -FilePath $exe -WorkingDirectory $entries[1].Directory -WindowStyle Normal -PassThru
        try {
            & node (Join-Path $PSScriptRoot 'windows-google-qa.mjs') $appData --verify
            if ($LASTEXITCODE -ne 0) { throw 'The installed app could not reopen the QA accounts.' }
        } finally {
            if (!$installedApp.HasExited) { [void]$installedApp.CloseMainWindow(); [void]$installedApp.WaitForExit(6000) }
        }
    } finally {
        if (!$installedApp -or $installedApp.HasExited) {
            foreach ($name in $credentialFiles) {
                $copy = Join-Path $appData $name
                if (Test-Path -LiteralPath $copy -PathType Leaf) { Remove-Item -LiteralPath $copy }
            }
            if (!$KeepTestInstalls) { Uninstall-QA $entries[0] }
        }
    }
    return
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
