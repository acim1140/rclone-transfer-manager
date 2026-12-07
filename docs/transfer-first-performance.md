# Transfer First performance investigation

The baseline is AlirDrive v0.3.2 at `dc02ae37eea753edaf918a9b0d02f22b1b0599ca`. This report covers the local `feature/sharing-preview` candidate. Both release builds use the isolated `AlirDrive Feature QA` application identifier and the existing Desktop OAuth configuration. Product version metadata is `0.3.2`.

## Root-cause audit

- The release baseline and candidate share the same Rclone lifecycle, transfer arguments, timeout, retry and conflict behavior. `Engine::command` removes ambient `RCLONE_*` overrides, then passes the managed configuration and the same Windows-protected configuration password. The recurrent transfer listener and progress publication remain event-driven. The candidate's transfer scheduling hook cancels the optional preview token and does not acquire the thumbnail cache or session lock.
- Plain-transfer measurements use the same Rclone binary path and verify identical bundled SHA-256. Both builds receive the same encrypted QA configuration seed, account and fixture within each pair. The launcher records the names of inherited proxy and runtime override keys. The probe verifies actual options and worker priority, and observes established TCP connections. It does not read the remote process's environment memory or collect per-process TCP byte totals.
- Both bundled and selected Rclone v1.76.0 executables had SHA-256 `acd80683e23151e93bbe0d6ffa74d26e542ec510332f630beecb9944f8d1a623`. The release launchers had no ambient Rclone, Go runtime, or proxy override names in the audited set.
- The preview server starts on demand. The candidate QA build counts its own Drive metadata, permission, image, Range and refresh requests in memory. Streaming payload bytes represent bytes read from Drive by the preview path. Rclone's own Google API traffic is outside those counters. The QA commands are enabled only for the separate QA identifier.
- The existing cancellation code checked a response while Hyper polled its body. A stalled reader could hold an upstream response open after Transfer First started. Transfer First now cancels the underlying connection independently of body polling. It still serves thumbnail cache hits without starting a Google request, and defers misses while transfer work is queued. This is a demonstrated preview lifecycle issue, separate from the earlier upload-only benchmark result.

## Method

Run `scripts/windows-release-performance.ps1` against a designated Windows temporary QA profile. `-Phase paired` uses one optimized release app at a time, hides its window, and verifies window state before and after every measurement. It opens Transfers and waits for startup Rclone children to exit. The baseline and candidate alternate A–B and B–A in equal numbers. The CLI control runs at rounds 1, 4, 7 and 10, without an app process from the test running. The report records wall time, time until Rclone starts, time after start, queue-side elapsed time, throughput, process-tree CPU time, peak private commit, and verified Google Drive MD5 values.

`-Phase isolation` uses the candidate release with seven conditions. The isolation test is descriptive, with deliberate playback and thumbnail conditions. `-ShareQaQuota` may distribute workload pairs across approved accounts. Each pair and its CLI control use only one account. `-LargePaddingMiB` sizes the larger synthetic MP4 using a standard `free` atom. The script checks the required quota before scheduling any uploads. Scratch files are retained on their authorized QA accounts.

The CLI controls use the same copy flags and input files without AlirDrive's separate destination check or UI instrumentation. Compare their spread to the release timings when assessing service variability. The app medians separately identify the time up to Rclone start and the elapsed time afterward.

The report preserves completed trials and records attempted trials separately. Results from a window-state protocol violation are labeled independently. `scripts/windows-release-performance-summary.mjs` reports median, range, MAD, an exact order-statistic interval for independent paired observations, and the 3% gate. Windows activity and service variation may make nearby observations dependent. CPU time is measured in seconds for the app process tree. Private commit can include memory outside resident RAM.

## Release results on 7 December 2026

The 36.72 MiB video completed ten release pairs and four CLI controls on one QA account, with 24 of 24 MD5 checks matching. Each release arm had one hidden application window and a Normal-priority Rclone worker. The worker executed `copyto` with 32 MiB chunks, four file transfers, four checkers, three retries, and no bandwidth limit. The complete recorded option string was identical. The candidate counted zero metadata, sharing, thumbnail, Range, media-byte and token-refresh requests in all ten measured arms. Its loopback preview server was unopened.

| Build | Runs | Wall median (s) | Wall range (s) | Wall MAD (s) | Prep (s) | After start (s) | MiB/s | CPU (s) | Private MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.3.2 release | 10 | 24.59 | 20.10–42.13 | 2.85 | 3.73 | 20.89 | 1.494 | 2.52 | 382.4 |
| Candidate release | 10 | 32.91 | 22.84–47.84 | 9.50 | 3.74 | 29.18 | 1.124 | 2.70 | 382.1 |
| Rclone CLI | 4 | 21.93 | 17.87–27.42 | 3.41 | — | — | 1.702 | 0.47 | 107.2 |

The median of ten paired duration changes was +11.45%. Individual changes ranged from −13.04% to +137.99%. The 97.85% median interval was −3.74% to +75.13%. The interval includes the 3% target, and the result is inconclusive. Rclone worker private commit was 107.23 and 107.19 MiB at the respective medians. Queue preparation differed by about 0.01 seconds. The timing difference appeared after the worker started. The counts rule out additional requests from the new feature modules during these measured uploads. They do not identify the cause of the worker-phase variation.

An earlier pilot used minimized windows. One CLI run and a complete baseline/candidate pair were recorded. A later run using that method was interrupted when a window left the required background state. Its queue history retained backend times of 36.44 seconds for the baseline and 29.40 seconds for the candidate. The candidate attempt lacked the matched window-state check and post-upload hash comparison, so it is a protocol exception. The hidden-window measurements followed a new, fixed plan. The original artifacts and attempt ledger are kept separately under the QA target directory.

The ten video pairs launched from each executable's own release directory. The Rclone executable, configuration, and local upload paths were absolute. The subsequent workload runner uses one common working directory for both release applications.

### Twenty small files

Twenty 64 KiB files completed ten release pairs and four CLI controls. All 480 MD5 checks matched. All ten candidate arms showed zero new feature requests. The median of paired duration changes was +0.92%. Individual changes ranged from −11.12% to +11.47%. The 97.85% interval was −6.32% to +3.70%, leaving the 3% gate inconclusive for this workload.

| Build | Runs | Wall median (s) | Wall range (s) | Wall MAD (s) | Prep (s) | After start (s) | MiB/s | CPU (s) | Private MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.3.2 release | 10 | 20.01 | 18.59–22.17 | 0.99 | 3.58 | 16.40 | 0.0625 | 2.95 | 347.9 |
| Candidate release | 10 | 19.93 | 18.83–22.59 | 0.62 | 3.56 | 16.22 | 0.0627 | 3.26 | 348.2 |
| Rclone CLI | 4 | 16.36 | 16.08–17.13 | 0.14 | — | — | 0.0764 | 0.30 | 71.0 |

### Larger synthetic video

The 42.72 MiB MP4 completed ten release pairs and four CLI controls. All 24 MD5 checks matched. The first nine pairs used the first QA account. The last pair used the second QA account for both release apps and its CLI control. The 76.72 MiB fixture originally planned exceeded the quota budget. The smaller enlargement allowed the full matched plan within existing quotas.

| Build | Runs | Wall median (s) | Wall range (s) | Wall MAD (s) | Prep (s) | After start (s) | MiB/s | CPU (s) | Private MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.3.2 release | 10 | 29.14 | 23.54–37.39 | 3.31 | 3.29 | 25.51 | 1.467 | 2.88 | 389.3 |
| Candidate release | 10 | 30.47 | 24.64–49.07 | 4.20 | 3.27 | 27.21 | 1.404 | 3.08 | 388.2 |
| Rclone CLI | 4 | 30.25 | 25.81–73.24 | 3.54 | — | — | 1.423 | 0.59 | 113.1 |

The median paired duration change was +9.74%. Individual changes ranged from −17.48% to +34.43%. The 97.85% interval was −5.49% to +31.24%, leaving the 3% gate inconclusive. Every candidate arm recorded zero additional sharing and preview requests. Median time from Rclone's first report of all payload bytes until job completion was 5.56 seconds on the baseline and 7.69 seconds on the candidate. The counter reports Rclone progress and carries no packet or server acknowledgment timestamps. It localizes an observed difference in job completion without identifying a cause.

The last CLI control took 73.24 seconds on the second QA account. The earlier three took 25.81–32.90 seconds on the first. All four were retained. One app attempt stopped before enqueueing because startup Rclone work had not settled. The setup wait was extended, the skipped arm was retried, and all previously measured arms were kept.

## Feature isolation

Each condition uploaded the same twenty 64 KiB files through the candidate release. All 140 MD5 checks matched. These are single-condition observations and measure whether each module did work. The duration differences alone cannot attribute a slowdown.

| Condition | Wall (s) | Prep (s) | CPU (s) | Private MiB | New requests or payload |
| --- | ---: | ---: | ---: | ---: | --- |
| New modules disabled | 20.88 | 3.96 | 3.63 | 354.4 | None |
| Sharing | 19.30 | 3.32 | 2.30 | 364.8 | 1 metadata and 1 permission request |
| Thumbnails | 20.35 | 3.21 | 2.23 | 367.8 | 3 metadata and 3 thumbnail requests |
| Preview server idle | 19.04 | 3.25 | 2.48 | 357.0 | None |
| Playback active | 19.74 | 3.32 | 4.39 | 467.2 | 16 Range requests and 15 MiB of media |
| Playback interrupted by Transfer First | 18.72 | 3.24 | 2.41 | 437.7 | 1 metadata request and 1 Range attempt before the active-transfer sample. Zero streamed bytes |
| All features enabled and idle | 19.20 | 3.41 | 2.16 | 362.3 | None during the idle observation or measured upload |

The Transfer First sample reached zero live ranges while Rclone was running. The Range and streamed-byte counters stayed constant from that sample through transfer completion. The first sharing automation attempt was recorded as a failed attempt because a WebView reload discarded its probe listener. The same planned condition was recovered with its listener reinstalled.

The three release workloads and the isolation matrix verified 668 file checks in total. The root cause of the earlier upload slowdown remains unproven. The experiments showed that plain uploads did not run the new feature requests, and demonstrated how Transfer First removes media traffic when a preview had been playing.

## Regression and security checks

TypeScript, the production frontend build, Cargo check, Clippy and Rust formatting passed. The Rust suite passed 18 tests. The isolated live token-refresh test also passed. The test suite includes a stalled-reader cancellation case. The npm production advisory scan reported zero advisories, and the source/history audit found no matching credentials across 83 candidate files, 135 Git blobs and 56 reachable commits.

Windows development runtime checks passed native multiselect, a Windows file-drop event with two files and a folder, cross-remote copy and move, cancel, retry after a failed connection, virtualized scrolling with 1,500 files, and persistence of transfer history and settings after restart. The restart test saves non-default Transfer First, thumbnail and cache preferences before closing the app, then checks them after relaunch.

The local NSIS archive passed integrity and payload checks. It contains the release app, x64 Rclone and its license notices, and standard installer assets. The package SHA-256 is `4cbeeffcb1396bc963bdb0b09ee23a8204695d5d1e8df78232b575492c915273`.

The QA wizard installed the baseline in an empty directory and replaced it with the candidate in the existing installation directory. Both installers report `0.3.2`, so this exercised same-version replacement. The installed executable hashes matched the respective NSIS payloads. The encrypted account files, settings and transfer history matched byte for byte across replacement. The installed candidate reopened both authorized Google QA accounts and loaded identity and quota. The wizard did not touch the separate existing AlirDrive installation.

The packaged release passed Drive permission changes on synthetic files and folders, preview rendering for all five supported categories, and byte-for-byte file and nested folder transfers including a copy between both QA accounts. Public link permissions on the synthetic file were reset to Restricted. The Transfer First check confirmed that no active ranges remained, media request and streamed-byte counters stopped increasing, a cached thumbnail stayed available, and an uncached thumbnail made no new request during upload.
