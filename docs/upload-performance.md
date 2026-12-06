# Google Drive upload benchmark

This benchmark uses the same Windows computer, Rclone v1.76.0 executable, encrypted QA configuration, Google account, source bytes, and new destination for each CLI and AlirDrive pair. The CLI timer starts at Rclone process launch. The app timer starts before local file inspection and ends on the job completion event. Preparation is measured separately up to the event indicating that the Rclone transfer process has started. AlirDrive runs in its Windows development build so the harness can observe transfer events through the local WebView. No network captures, raw Rclone logs, config passwords, or user tokens are included in the reports.

## Upload arguments

| Purpose | Arguments |
| --- | --- |
| Command and endpoints | Uploads use `copyto` for files and `copy --create-empty-src-dirs` for folders. The transfer engine also uses `moveto` for move jobs. An argument separator precedes the source and destination. |
| Connection | `--config`, `--ask-password=false`, `--contimeout` capped at 30 seconds, and the configured `--timeout` for idle network I/O. |
| Progress and logs | `--use-json-log --log-level INFO --stats 1s --stats-log-level INFO`. |
| Parallelism | `--transfers` is files per job. `--checkers 4` controls Rclone's checkers. AlirDrive independently limits simultaneous jobs. |
| Retries | The configured retry setting supplies both `--retries` and `--low-level-retries`. |
| Google Drive chunks | `--drive-chunk-size <size>M`. Rclone validates its effective value with `backend get -o chunk_size`. The benchmark also samples the flags passed to actual AlirDrive upload processes. |
| Bandwidth | The application adds `--bwlimit <rate>k` only when the configured limit is positive, and removes inherited `RCLONE_` options other than the config password used for external configurations. The benchmark checks that the app does not pass a cap. Rclone v1.76.0 defaults to a Drive API pacer minimum sleep of 100 ms and a burst of 100 requests. |
| Conflicts | Skip, Rename, and Fail use `--ignore-existing` after the application's conflict handling. Overwrite uses `--ignore-times`. Benchmark uploads always start with empty destinations and use the Fail policy. |

Rclone's default Drive upload cutoff is 8 MiB. Files below it do not exercise resumable chunk sizes. A resumable upload buffers a chunk per active file and sends chunks sequentially for a single file. [Rclone Drive options](https://rclone.org/drive/) · [Rclone v1.76.0 uploader](https://github.com/rclone/rclone/blob/v1.76.0/backend/drive/upload.go)

The configured default bandwidth limit is 0 KiB/s. The normal installation on the test machine also used 0. A separate recorded-demo profile used 1,024 KiB/s so the progress panel would stay visible during recording. The benchmark profile used 0. Custom remote settings have their own precedence rules in Rclone. [Rclone configuration precedence](https://rclone.org/docs/#precedence)

## Paired CLI and AlirDrive results

Measured on an eight-logical-processor Windows 11 x64 machine with an Intel Core i5-1135G7. Each pair used the same bytes and Google QA account. Columns with two values list CLI then AlirDrive. Memory columns cover Rclone, and app CPU covers the measured desktop process tree.

### One file

| Chunk MiB | File MiB | Wall time s | MiB/s | App preparation s | Rclone private commit MiB | Rclone working set MiB | CPU s | Logged retries |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 33 | 21.22 / 23.83 | 1.555 / 1.385 | 3.66 | 94.4 / 94.0 | 76.2 / 76.7 | 0.42 / 2.34 | 0 / 0 |
| 16 | 33 | 22.13 / 23.76 | 1.491 / 1.389 | 3.61 | 102.5 / 101.7 | 85.0 / 84.4 | 0.45 / 2.34 | 0 / 0 |
| 32 | 33 | 21.43 / 29.28 | 1.540 / 1.127 | 3.84 | 104.8 / 104.2 | 86.6 / 85.9 | 0.55 / 2.67 | 0 / 0 |
| 64 | 65 | 54.05 / 51.89 | 1.203 / 1.253 | 3.73 | 135.8 / 136.5 | 117.2 / 117.6 | 0.75 / 3.48 | 0 / 0 |
| 128 | 129 | 79.63 / 76.40 | 1.620 / 1.688 | 3.69 | 200.8 / 200.8 | 182.1 / 181.8 | 1.02 / 3.98 | 0 / 0 |
| 256 | 257 | 133.44 / 146.01 | 1.926 / 1.760 | 3.60 | 328.7 / 328.6 | 309.7 / 309.4 | 2.22 / 7.58 | 0 / 0 |

### One folder with 40 files of 64 KiB

| Chunk MiB | Wall time s | MiB/s | App preparation s | Rclone private commit MiB | Rclone working set MiB | CPU s | Logged retries |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 27.57 / 31.30 | 0.091 / 0.080 | 3.96 | 72.4 / 71.6 | 54.8 / 54.1 | 0.34 / 2.58 | 0 / 0 |
| 16 | 26.45 / 30.79 | 0.095 / 0.081 | 4.54 | 71.6 / 71.1 | 54.1 / 53.6 | 0.42 / 2.77 | 0 / 0 |
| 32 | 27.96 / 29.98 | 0.089 / 0.083 | 3.46 | 72.2 / 71.6 | 54.9 / 54.5 | 0.34 / 2.64 | 0 / 0 |
| 64 | 25.64 / 31.60 | 0.097 / 0.079 | 3.61 | 72.5 / 72.1 | 55.3 / 54.9 | 0.41 / 2.89 | 0 / 0 |
| 128 | 26.58 / 30.70 | 0.094 / 0.081 | 3.70 | 71.6 / 71.5 | 54.1 / 54.1 | 0.38 / 3.06 | 0 / 0 |
| 256 | 25.97 / 31.33 | 0.096 / 0.080 | 4.70 | 72.8 / 72.7 | 54.9 / 55.0 | 0.48 / 2.42 | 0 / 0 |

Every requested chunk size was verified with Rclone's `backend get` and observed on the actual AlirDrive upload process. No `--bwlimit` or `--bwlimit-file` flag appeared. The app spent 3.46–4.70 seconds before starting its upload process, including local inspection and a remote destination check. In the one-file cases, transfer duration varied in both directions after that preparation. CPU averaged at most 1.25% of machine capacity across the AlirDrive matrix runs. Peak private commit across the app and sampled children, including WebView2, ranged from 406.7 to 667.7 MiB.

The 33 MiB comparisons show a 10 MiB Rclone private-commit reduction in AlirDrive at 8 versus 32 MiB and similar CLI throughput across 8–32 MiB. Larger settings are paired with larger source files so that each test crosses the requested chunk boundary. Results above 32 MiB therefore measure matched CLI/app pairs, with file size and run-to-run connection variation also affecting comparisons across settings. Each matrix pair ran once on this machine and connection. An earlier pilot with a 257 MiB source and 32 MiB chunks completed in 303.76 seconds in the CLI and 554.97 seconds in AlirDrive's persisted job timestamps. The app pilot exceeded the observer timeout, so the comparable app CPU, memory, and preparation measurements are unavailable. These measurements cannot isolate connection variability for the pilot. The Google Drive website was outside the measured comparison.

Queue preparation previously launched `rclone config paths` even though the application already supplies an explicit `--config` for every command. Twelve isolated Windows measurements of that redundant invocation took 107–128 ms, with a median of 114 ms. The queue now uses the engine's explicit path, still protects the configuration as a local transfer endpoint, and recognizes equivalent paths saved in older job records. It still checks the remote destination before running a transfer. That check enforces the chosen name-conflict behavior and refuses a name occupied by an incompatible file or folder.

## Small-file parallelism

Each row shows the mean of two uploads, and the range of peak private commit for the Rclone processes. The test order was baseline, higher parallelism, higher parallelism, baseline.

| Workload | Setting | Mean wall time | Change | Rclone private commit |
| --- | --- | ---: | ---: | ---: |
| 40 files in one folder | 4 concurrent files | 29.86 s | — | 71.9–73.4 MiB |
| 40 files in one folder | 8 concurrent files | 20.25 s | 32% less time | 72.6–73.6 MiB |
| 16 files selected individually | 2 concurrent jobs | 71.29 s | — | 139.9–140.3 MiB |
| 16 files selected individually | 4 concurrent jobs | 35.86 s | 50% less time | 276.6–277.2 MiB |

The folder uses one Rclone process, which can overlap more small-file uploads within a job. The individual selection creates one Rclone process per active job and incurs per-job destination checks. Running more of those jobs in parallel reduces completion time and increases the number of Rclone processes and their aggregate memory. No retries were visible in these runs. The High Performance preset exposes the measured values and keeps the 32 MiB chunk size. Balanced keeps the existing default settings. Low Memory limits simultaneous work and uses an 8 MiB chunk.

With the same 40 file contents at 32 MiB, the individual selection took 173.72 seconds versus 29.98 seconds for the folder. Both used the same settings and two concurrent jobs. The individual selection peaked at 139.9 MiB of Rclone private commit and consumed 10.55 sampled Rclone CPU seconds. This confirms that the separate transfer jobs are a meaningful source of overhead for small files on this connection.

## Speed and completion

The pilot CLI run sent 257 MiB in 303.76 seconds, averaging 0.85 MiB/s. Rclone reported a peak estimate of 16 MiB/s. Its byte counter reached the input size about 2.4 seconds before its final stats and 4.2 seconds before the process exited. The resumable uploader accounts for data while reading it into memory, and Rclone computes its speed from its accounting stream. AlirDrive labels active speed as estimated, shows Finalizing when an active upload reaches its reported byte total, and shows a measured average for successful uploads with no recorded errors. The completed average divides final accounted bytes by monotonic elapsed time from job preparation to completion, excluding queue wait. [Rclone accounting source](https://github.com/rclone/rclone/blob/v1.76.0/fs/accounting/stats.go)

## Run the benchmark

Use the isolated Windows QA setup in the [development guide](development.md). Close other transfers. Set `RTM_UPLOAD_APP_PID` to the isolated development app's process ID and run the following from the repository root.

~~~powershell
node scripts/windows-google-qa.mjs <qa-profile> --upload-benchmark
node scripts/windows-google-qa.mjs <qa-profile> --upload-tune
~~~

The chunk matrix uses 33 MiB files for the 8, 16, and 32 MiB settings, 65 MiB for 64, 129 MiB for 128, and 257 MiB for 256. The smaller-file workload uploads 40 files of 64 KiB. The parallelism experiment repeats the 40-file folder upload with four and eight Rclone transfers, and repeats the 16-file selection with two and four concurrent AlirDrive jobs. Transfers run sequentially so they do not share the test machine's upload link.

The harness validates free quota, creates a uniquely named Drive test folder, and leaves its files available for review. It restores the initial application settings and writes sanitized JSON Lines measurements under `src-tauri/target/upload-benchmark`. Peak private commit and working set are sampled. Working set can include shared memory. App CPU includes the sampled Rclone upload processes, desktop, and WebView2 with the transfer page visible. It excludes separate Rclone commands that run during preflight. Short-lived processes can exit between samples. Retry counts cover retries visible in the available Info/error messages.

## Compare Firefox, Rclone CLI, and AlirDrive

Use the first authorized account in the isolated live QA profile for all three methods. Place a synthetic MP4 over 32 MiB in `src-tauri/target/upload-comparison-v032/upload-qa-video.mp4`. The runner also creates 40 independent 64 KiB fixtures. Open Firefox with a separate local profile at `src-tauri/target/qa-drive-web-v032`, enable WebDriver BiDi on loopback port 9256, and complete Google sign-in manually. The Windows QA runner validates that the Firefox sampler targets this profile. Supply the process IDs of that browser and the isolated AlirDrive instance.

~~~powershell
$firefoxProfile = Join-Path $PWD 'src-tauri\target\qa-drive-web-v032'
New-Item -ItemType Directory -Path $firefoxProfile -Force | Out-Null
& 'C:\Program Files\Mozilla Firefox\firefox.exe' -no-remote -profile $firefoxProfile --remote-debugging-port 9256 'https://drive.google.com/drive/my-drive'
# In the test terminal, set RTM_UPLOAD_FIREFOX_PID and RTM_UPLOAD_APP_PID.
node scripts/windows-google-qa.mjs <qa-profile> --upload-comparison
~~~

The runner rotates the order of the three methods over three rounds for each workload, then starts them together in fresh destinations for a fourth round. Firefox sends the fixtures through the real Drive Web file upload control. The other methods use the same Rclone build and a 32 MiB chunk size. Browser timing starts at file submission and ends when Drive Web shows completion. CLI timing covers the Rclone process, and app timing covers local inspection, queue validation, the remote destination check, and the upload job. After each timed run, Rclone reads the uploaded sizes and Google Drive MD5 hashes and compares them with the local manifest. The sanitized results are written to `src-tauri/target/upload-comparison-v032`. Browser-internal retries are unavailable. Close this isolated Firefox instance when testing is complete.

The synthetic MP4 contained 38,505,709 bytes (36.72 MiB). Firefox 161.0.1 used the real Drive Web account and selected the files through its loopback WebDriver session after Windows UI Automation did not reliably open the picker. The small-file workload selects 40 files in Firefox and uploads one folder containing the identical files in the Rclone methods. All destinations are separate folders under the same authorized test account.

### Video, one method at a time

| Method | Three wall times (s) | Median MiB/s | Median CPU time (s) | Peak private commit, median / max (MiB) | Recorded retries |
| --- | --- | ---: | ---: | ---: | --- |
| Firefox | 295.94, 292.92, 328.49 | 0.124 | 55.39 | 1,859.0 / 1,905.0 | Unavailable |
| CLI | 25.34, 25.64, 30.58 | 1.432 | 0.47 | 106.8 / 107.7 | 0 |
| AlirDrive | 28.49, 31.19, 79.79 | 1.177 | 2.91 | 400.6 / 404.0 | 0 |

All nine video uploads matched the source byte count and MD5. AlirDrive preparation took 4.30–4.84 seconds on these runs. The 114 ms reduction was measured separately as the cost of the removed local process. The third AlirDrive upload spent most of its extra time after preparation. In the first two app rounds, Rclone reported a peak of 16 MiB/s, and its byte count reached the source size 3.34 and 3.10 seconds before job completion. The app marks active speed and ETA as estimates and keeps the progress display indeterminate during finalization. The browser results describe progress from file submission to completion for this Firefox session and connection.

### Forty 64 KiB files, one method at a time

| Method | Three wall times (s) | Median MiB/s | Median CPU time (s) | Peak private commit, median / max (MiB) | Recorded retries |
| --- | --- | ---: | ---: | ---: | --- |
| Firefox | 37.46, 23.17, 23.37 | 0.107 | 23.42 | 2,452.5 / 2,674.7 | Unavailable |
| CLI | 29.20, 27.77, 27.56 | 0.090 | 0.36 | 71.8 / 72.4 | 0 |
| AlirDrive | 32.31, 34.73, 33.23 | 0.075 | 4.91 | 376.0 / 376.4 | 0 |

The Drive file listing matched all 40 names, sizes, and hashes in every small-file run. The earlier controlled parallelism test supports using High Performance for this workload. Balanced uses four file transfers per job and remains the initial configuration.

### Bandwidth competition

The three methods started within 0.79 seconds for the video and within 0.94 seconds for the small files. Each row is a single concurrent trial. Private commit covers the sampled process tree, including the respective browser when applicable.

| Workload | Method | Wall time (s) | MiB/s | CPU time (s) | Peak private commit (MiB) |
| --- | --- | ---: | ---: | ---: | ---: |
| Video | Firefox | 299.12 | 0.123 | 83.83 | 2,854.4 |
| Video | CLI | 35.24 | 1.042 | 0.70 | 107.7 |
| Video | AlirDrive | 78.71 | 0.467 | 6.13 | 408.9 |
| 40 small files | Firefox | 11.85 | 0.211 | 16.81 | 3,127.1 |
| 40 small files | CLI | 28.97 | 0.086 | 0.52 | 72.4 |
| 40 small files | AlirDrive | 32.49 | 0.077 | 6.38 | 380.4 |

All six concurrent uploads matched the local manifests. The CLI and AlirDrive recorded zero retries. Firefox's internal retries were unavailable. Across the 24 verified uploads there were 12 video and 480 small-file checksum matches.

### Local Windows resource sample

In a separate QA profile, an 8 MiB local fixture uploaded at the explicit 512 KiB/s test limit and completed in 16.84 seconds. A pair of six-second samples captured the desktop and WebView2 processes and, during upload, the active Rclone process. These samples describe the local fixture and remain separate from the live Google Drive benchmark.

| Fixture state | CPU across eight logical processors | Private resident MiB | Private commit MiB |
| --- | ---: | ---: | ---: |
| Idle | 0.00% | 271.8 | 336.3 |
| Throttled local upload | 0.55% | 284.9 | 400.6 |

The Windows regression check also accepted a manual drop from File Explorer onto the `docs` folder of the isolated `fixture-a` remote. AlirDrive recorded the 38-byte transfer as completed with zero errors. The destination SHA-256 matched the source. This check used a local fixture, separate from the live Google Drive tests.
