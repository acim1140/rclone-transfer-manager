# Windows development and builds

Use Windows x64, Node.js 22 or later, the MSVC Rust toolchain, Visual Studio C++ Build Tools with the Windows SDK, and WebView2. Run these commands from the repository root.

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
npm.cmd ci
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/prepare-rclone.ps1
npm.cmd run typecheck
npm.cmd run build
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
npm.cmd run tauri dev
```

The Windows cryptography integration test needs a Windows user session with an available DPAPI profile. The test starts the bundled executable with a temporary configuration and uses an isolated test value. It makes no Google API requests.

Vite listens on `127.0.0.1:1420` and excludes `src-tauri` from file watching and serving. Keep the Rust build cache. Close the running development app before separate Cargo checks on Windows if an executable or resource is locked.

## Installer

Load the [developer Google credentials](google-oauth.md) in the build shell for an official installer. Local QA builds can exercise the app and the bundled Rclone with synthetic local remotes. Their Google sign-in button is unavailable when the build has no client.

```powershell
npm.cmd run tauri build
$version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
$installer = Get-Item ("src-tauri/target/release/bundle/nsis/AlirDrive_" + $version + "_x64-setup.exe")
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer.FullName).Hash.ToLowerInvariant()
Set-Content -Encoding ascii -LiteralPath ($installer.FullName + '.sha256') -Value "$hash  $($installer.Name)"
```

The build verifies the pinned official Rclone archive. NSIS includes the x64 executable, attribution, and license. The last wizard page lets users start the app or create a desktop shortcut. Both options start unchecked. The installer is unsigned. Test installation and upgrade in a disposable Windows x64 profile. Leave any installation that contains personal data outside the test.

Pushes run the **Windows CI** checks. An authorized maintainer can dispatch **Windows CI** with the **official** input to build a candidate installer and SHA-256 checksum. Review the verification status and test the candidate. Publishing the tested installer requires separate maintainer approval.

The official site is [alirdrive.my.id](https://alirdrive.my.id/). The repository contains draft policy text for maintainer review. Update the official policy pages through the approved website workflow before submitting verification.

## Upgrade from Rclone Transfer Manager

AlirDrive uses the same Tauri identifier, `io.github.acim1140.rclonetransfermanager`. This preserves the location of Windows profile data, WebView2 preferences, settings, history, encrypted config and DPAPI key. Existing explicit Rclone config paths stay in settings. When older settings used Rclone's default implicitly and there is no app-managed config, AlirDrive looks up Rclone's legacy default and records the existing file path. The original Rclone file stays where it was. Older installs without a settings file can select the legacy configuration under **Settings → Advanced**.

NSIS registers AlirDrive under the new product name. An older Windows Programs entry can still be present. Close the old application before running AlirDrive. If you uninstall the old entry, leave any option to remove application data unchecked because both names use the same Windows data identifier.

Test the upgrade in a disposable Windows profile with recognizable QA settings and files. Verify the same data path, settings, history and configured accounts after starting AlirDrive.

For a wizard and profile-preservation check, put the Rclone Transfer Manager v0.3.1 installer and the AlirDrive candidate installer in the NSIS output folder. Run `powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File scripts/windows-installer-qa.ps1` on an interactive desktop. The runner uses empty program directories, checks the installed executable and Rclone version, and compares existing profile files before and after. With `-UseInstalledLegacy` it uses an existing Rclone Transfer Manager v0.3.1 installation and leaves that program in place. Use a separate Windows account for clean-profile and end-to-end account access checks.

## Isolated smoke test

Use a new directory under `src-tauri/target` for each clean fixture run.

```powershell
node scripts/windows-smoke.mjs src-tauri/target/qa-user --prepare
$env:RTM_DEV_DATA_DIR = Join-Path $PWD 'src-tauri\target\qa-user\state'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:RTM_DEV_DATA_DIR 'webview'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9237 --remote-debugging-address=127.0.0.1'
npm.cmd run tauri dev
```

In a second terminal, run `node scripts/windows-smoke.mjs src-tauri/target/qa-user`. The runner validates the configuration path and fixture remote names before performing file mutations. Use `--large` for the 1,500-file case and `--persist` after restarting the same fixture profile. Close the debug instance and clear the DevTools options when done.

The native dialog can be exercised with `--picker=files`, `--picker=folders`, or `--picker=folder`. Select fixture paths within the QA directory and outside its `state` subdirectory. These modes validate the dialog selection and start no transfers. On an interactive Windows desktop, set `RTM_SMOKE_APP_PID` to the fixture process ID and use `--picker=files --picker-count=2 --automate-picker` to select both prepared files. Run `--drop` to create a disposable file and check its Explorer drop into the fixture's `docs` folder. Add `--automate-drop` with the same process ID to exercise the native Windows file-drop transport with two files and a folder. This check briefly moves the pointer in the QA window.

## Live Google QA

Load the developer Desktop client using the [OAuth guide](google-oauth.md). Use an authorized Google test account and a separate Windows temporary profile such as `%TEMP%\AlirDrive-LiveQA-example`. Use the profile as `RTM_DEV_DATA_DIR` and put WebView2 data under its `webview` subdirectory. Set the WebView2 DevTools port to `9247` on loopback for this run. Run `node scripts/windows-google-qa.mjs <profile> --connect` and complete consent in the system browser. Run it once per authorized account. The verifier checks the displayed identity, photo when provided, quota, and local encryption without printing account addresses or tokens.

Run `node scripts/windows-google-qa.mjs <profile> --transfer` to upload and download a small fixture and check identical contents. With two connected accounts, it also checks a cross-account copy. Each run creates a uniquely named QA directory in the necessary Drive accounts. It reports the name and leaves the directory available for review. Local transfer fixture files are kept outside the app profile. Close the QA instance to disable its loopback DevTools endpoint.

See [Google Drive upload benchmarks](upload-performance.md) for the paired CLI and desktop workloads, chunk validation, and parallelism tests.

Use `node scripts/windows-google-qa.mjs <profile> --lifecycle` only with two approved QA accounts. It disconnects the first local account, revokes the second account's Google grant, and waits for two browser approvals to restore both. Google's revocation can affect other grants for that account under the same Google Cloud project.

To verify token refresh, keep the app closed and use the same developer Desktop client environment. Set `RTM_LIVE_REFRESH_PROFILE` to the name of the existing temporary profile, without its path, and run `cargo test --locked --manifest-path src-tauri/Cargo.toml rclone_refreshes_an_expired_live_qa_token -- --ignored`. The test changes expiry in the encrypted QA configuration and makes a Drive quota request through Rclone. It checks that Rclone persisted a renewed expiration and restores the original local token if verification fails. Use an authorized disposable test account.

Use `scripts/windows-memory.ps1` with the application PID for private resident, total resident, shared-page and private commit figures. Summed working sets can count the same shared pages more than once. Record viewport, dataset, WebView2 version, process set, and sample duration for a before/after comparison.

For a repeatable fixture workload, set `RTM_SMOKE_APP_PID` and run the smoke script with `--benchmark`. It samples idle and transfer CPU and memory, then verifies an 8 MiB fixture upload at a 512 KiB/s bandwidth limit. For an approximate startup sample, set `RTM_SMOKE_START_MS` to the Unix time in milliseconds just before starting the app. The measured interval includes polling for the first file row.
