# Sharing, preview, and performance

For the release-build follow-up and Transfer First investigation, see [Transfer First performance](transfer-first-performance.md).

This page describes the local feature candidate based on v0.3.2. Candidate builds retain the development version metadata. Rclone v1.76.0 runs upload and download operations, with the same transfer arguments and presets as the baseline.

## Sharing

Use **Share** in the context menu of a Google Drive file or folder. The app loads permissions when the dialog opens. The dialog identifies individual access, general link access, and inherited permissions when Google supplies that information. Adding a recipient can ask Google to send an invitation email. The shared link is the Drive link to the item. Changes to general link access require explicit confirmation.

The backend checks `capabilities.canShare` and uses the Drive Permissions API. Google continues to enforce ownership, inherited access, and organization policy. The interface leaves ownership and manager permissions to Google Drive. **Restricted** removes direct public-link permissions, with individual grants still visible in the dialog. [Drive sharing guide](https://developers.google.com/workspace/drive/api/guides/manage-sharing)

## Preview and transfer priority

- Image previews use the Drive thumbnail. Grid thumbnails load for visible images, video, and PDF items, with two concurrent requests and a 256 KiB response limit per thumbnail. The cache is keyed by account, file, and revision and lives in the application's memory. Entries can be reused for up to five minutes. Settings determine its size, from 0 to 64 MiB. Access changes inside the app invalidate the relevant entries, and account or configuration changes clear it.
- Text previews read the first 64 KiB using a bounded Range request. Preview of supported video and audio uses WebView2 playback over loopback. PDF.js loads on demand and fetches the ranges needed for rendering a page. Media requests are capped at 1 MiB per range. PDF has a separate 16 MiB fetch budget per open preview and caps the size of decoded page images. The viewer reports unavailable formats, missing thumbnails, unsupported codecs, and failed ranges and offers download as a fallback.
- The loopback server starts when a playable preview needs it. It binds to IPv4 loopback on one of three fixed ports, requires the app origin and exact host, and uses random session identifiers valid for up to 20 minutes. The OAuth credential stays in Rust and Rclone. Closing a preview invalidates its session and cancels its HTTP request. The server checks the provider's byte range before streaming the body and refuses a response that ignores the requested range.
- **Transfer First** is enabled by default. A transfer starts on its normal worker and cancels active preview connections, including responses waiting for a slow reader. Existing thumbnails remain visible and a cache hit may be shown while transfer is active. A cache miss waits until the transfer queue clears. On reopening playback, the viewer keeps the last position from the current dialog. Sharing runs separately from the transfer queue and fetches permissions again after a change.
- PDF rendering uses the bundled PDF.js worker. Its page assets load only when a user opens a PDF. Video and audio begin loading for playback on demand via native media controls.

The permission list can contain names, email addresses, roles, and domains. The feature sends them only between the user's AlirDrive process and Google. Thumbnail bytes, text excerpts, and playback chunks stay on the device and leave memory as the dialog closes, the cache evicts entries, or the account changes. The app uses the existing `https://www.googleapis.com/auth/drive` scope and Rclone's refresh mechanism. See the [verification candidate notes](google-verification.md#sharing-and-preview-feature-candidate) and [Google's Drive scope documentation](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

## QA and performance procedure

Use two authorized QA Google accounts and only synthetic files. The live check runs from the Google QA dev profile with `--drive-feature`. It verifies the permission lifecycle without sending invitations and checks that restrictions are restored. The `--drive-priority` check uses its fixture folder and a deliberately throttled upload to confirm that the default priority rejects additional media ranges during the transfer.

For comparative upload measurements, retain the v0.3.2 debug executable and built frontend in `src-tauri/target/qa-baseline-v032` and prepare the candidate debug executable and frontend. Use `scripts/windows-feature-performance.ps1` with an authorized `-OriginProfile` and the named `-Fixture` created by the live feature check. It opens two isolated WebView QA profiles against the same Drive account. The loopback harness serves the archived baseline and the candidate frontend separately. It needs ports 1420, 9247, and 9248 free.

The benchmark rotates baseline and candidate conditions for the same synthetic 36.72 MiB video and a folder of twenty 64 KiB files. Candidate runs cover plain transfer, an open sharing dialog, grid thumbnails, and active media playback. The thumbnail and active-playback runs opt out of the default pause to measure contention. The other candidate runs use the default priority. The script records wall time, time to start Rclone, throughput, CPU time, private memory, observed errors, and Drive MD5 or local SHA-256 validation. It repeats noisy cases and measures baseline and candidate downloads separately. The sanitized raw reports stay under `src-tauri/target/qa-preview-performance`.

The `-LocalControl` flag compares the same app transfer entry point and two workloads using a disposable local Rclone remote instead of Google Drive. Both builds use the same explicit cap, 4,096 KiB/s for video and 128 KiB/s for the folder, to provide a stable duration for CPU and process-tree sampling. The test verifies local SHA-256 and requests Windows foreground activation for each measured app. This comparison checks the local transfer path under controlled throughput.

## Google Drive benchmark on 6 December 2026

On the same Windows host and QA account, baseline and candidate used Rclone v1.76.0, a 32 MiB Drive chunk, and unlimited bandwidth. The table reports medians across 60 completed runs. CPU is process-tree CPU time in seconds. Memory is sampled peak private commit for the app process tree, including WebView2 and the measured Rclone worker. These are private allocations, and some pages may be outside physical RAM.

| Workload | Build and condition | Runs | Wall time (s) | MiB/s | Start (s) | CPU (s) | Private MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Video upload | v0.3.2 plain | 5 | 32.83 | 1.119 | 3.32 | 2.44 | 390.6 |
| Video upload | Candidate plain | 5 | 55.24 | 0.665 | 3.30 | 3.83 | 483.0 |
| Video upload | Candidate sharing | 5 | 29.83 | 1.231 | 3.24 | 2.78 | 480.6 |
| Video upload | Candidate thumbnails | 5 | 28.38 | 1.294 | 3.07 | 2.63 | 482.7 |
| Video upload | Candidate playback | 5 | 40.16 | 0.914 | 3.70 | 8.55 | 505.9 |
| Folder upload | v0.3.2 plain | 5 | 19.14 | 0.065 | 3.36 | 2.70 | 362.2 |
| Folder upload | Candidate plain | 5 | 18.98 | 0.066 | 3.28 | 2.83 | 450.2 |
| Folder upload | Candidate sharing | 5 | 18.75 | 0.067 | 3.08 | 1.73 | 451.2 |
| Folder upload | Candidate thumbnails | 5 | 19.03 | 0.066 | 3.24 | 1.86 | 452.9 |
| Folder upload | Candidate playback | 3 | 19.99 | 0.063 | 3.30 | 4.42 | 463.2 |
| Video download | v0.3.2 plain | 3 | 18.56 | 1.979 | 3.72 | 1.89 | 355.8 |
| Video download | Candidate plain | 3 | 19.89 | 1.846 | 3.90 | 2.11 | 456.5 |
| Folder download | v0.3.2 plain | 3 | 10.31 | 0.121 | 2.46 | 1.25 | 362.0 |
| Folder download | Candidate plain | 3 | 10.52 | 0.119 | 2.56 | 1.27 | 437.2 |

All 611 file comparisons matched. The plain video upload exceeded the 3% regression target after five repeats, with upload times of 26.57–50.09 seconds for the baseline and 26.53–86.38 seconds for the candidate. The median start times differed by 0.02 seconds and median Rclone private memory by 0.4 MiB. The observed time difference was within the Rclone transfer phase. The run does not establish the cause of that spread. Plain video download took 7.2% longer at the median. Plain folder upload was 0.8% faster and plain folder download took 2.0% longer.

The comparison used QA debug executables with production-built frontend assets. It was recorded before the final thumbnail eviction and media decoder cleanup refinements. The WebView foreground state was not explicitly controlled in this run, which limits interpretation of the process-tree memory difference. The main frontend bundle in the final candidate is 106.29 kB gzip. The PDF viewer and worker load separately on demand.

### Follow-up plain Google Drive video upload

`-PlainVideo` re-ran the video upload on the final candidate. It alternated five uploads per build. All ten remote MD5 values matched. The median candidate duration was 28.7% greater and throughput 22.3% lower. After the job entered the running state, median wall time was 20.07 seconds for the baseline and 26.84 seconds for the candidate. Queue history independently recorded 23.07 and 29.80 seconds of backend time including preparation. Both builds reported zero transfer errors. Sampled Rclone private commit was approximately 107 MiB in each build.

| Build | Runs | Wall time (s) | MiB/s | Start (s) | CPU (s) | Private MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.3.2 | 5 | 23.43 | 1.567 | 3.43 | 2.30 | 392.0 |
| Final candidate | 5 | 30.15 | 1.218 | 3.39 | 2.59 | 391.1 |

The five baseline runs recorded successful Windows foreground activation. The five candidate runs did not. The measured result exceeds the 3% target, and the unmatched foreground state and large spread limit attribution. The cloud video benchmark remains a release blocker.

## Controlled local comparison

The final candidate and archived v0.3.2 baseline ran the capped local workload three times each per build and workload. All 126 SHA-256 comparisons matched. The median duration change was +1.2% for video and −0.7% for the folder. Windows reported foreground activation for 11 of the 12 runs.

| Upload workload | Build | Wall time (s) | MiB/s | Start (s) | CPU (s) | Private MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Video | v0.3.2 | 9.90 | 3.709 | 0.48 | 0.75 | 363.3 |
| Video | Candidate | 10.02 | 3.664 | 0.61 | 1.00 | 367.3 |
| Folder | v0.3.2 | 10.92 | 0.115 | 0.69 | 1.94 | 355.1 |
| Folder | Candidate | 10.84 | 0.115 | 0.57 | 1.44 | 355.4 |

## QA package validation

The local package uses an isolated AlirDrive Feature QA identifier. The NSIS archive passed extraction and integrity checks. It contains the release executable, the pinned Rclone v1.76.0 binary and its notices, and standard installer files. The release executable extracted from that package was tested from its separate Windows data directory with two Google QA accounts.

The test granted and revoked access for a synthetic folder and checked the viewer, commenter, and editor roles and public-link confirmation for a separate synthetic file. Google notification email delivery was disabled for QA. All public link access was reset to Restricted. The packaged WebView opened the sharing dialog and rendered an image, PDF, text excerpt, video and audio. The video upload and download had the same SHA-256. Loopback tests checked byte ranges, rejected a foreign origin and invalid multi-range request, and verified that closing a preview invalidated the URL.

Additional packaged regression tests checked account identity, switching and encrypted profile storage, file and nested-folder transfers, and copying between the two Google accounts. A throttled QA upload verified that the default transfer priority rejects new preview ranges and sessions during the transfer. The test cancelled that upload and restored the profile's settings. Wizard installation, actual invitation delivery, and organization-specific Shared Drive policies are outside these results.
