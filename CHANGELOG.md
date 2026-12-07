# Changelog

## Unreleased

- Added Google Drive sharing for files and folders, including recipients, link access, and permission management.
- Added on-demand thumbnails, bounded text previews, ranged playback and PDF views, and a transfer-priority setting for media.
- Enabled Transfer First by default. It stops preview streaming when transfers start and keeps cached thumbnails available.

## 0.3.2

- Added Balanced, High Performance, and Low Memory transfer presets and enabled 8 MiB Google Drive chunks. Existing transfer settings and active jobs are preserved.
- Removed a redundant Rclone process from queue preparation and preserved destination conflict checks and transfer integrity checks.
- Clarified estimated speed and ETA, added a finalizing state, and reported the measured average after a successful upload.
- Added repeatable Google Drive upload comparisons with Firefox, Rclone CLI, and AlirDrive, including post-upload hash verification.

- Run Windows checks on source pushes and package installers only on manual workflow dispatch.

- Improved Windows file-drop targeting and feedback, including drops onto subfolders. Verified native Windows drops containing two files and a folder.
- Applied application data transfer protections to QA profiles and kept dummy transfer files in a separate directory.
- Verified system-browser Google sign-in, identity and storage displays, and transfers between two authorized Google Drive accounts.
- Rebranded the Windows app, installer, icon, metadata, and documentation as AlirDrive and linked the official website.
- Preserved the existing Windows data identifier. Upgrades can retain the previous implicit Rclone configuration path, alongside existing explicitly configured paths.
- Added explicit Google grant revocation alongside local account removal.
- Added a managed Rclone process queue, structured progress, per-file statistics, transfer history, cancellation, retry, and name conflict policies.
- Added file navigation history, list and grid layouts, a virtualized list, multi-selection, copy/cut/paste, drag-and-drop, native pickers, previews, and confirmation for deletion.
- Added Google Drive sign-in with the application's Desktop client, the default browser, loopback callback, and PKCE. Connected Google accounts have automatic identifiers and local credentials.
- Added account name, email, optional profile image, nickname, connection details, account switching, and quota from Google Drive.
- Added the global transfer panel with queue and progress updates, minimize and restore, completed results, retry, and opening download folders.
- Added English, Bahasa Indonesia, and System Default, with immediate updates and locale-aware formatting.
- Isolated the app's default Rclone configuration from the global CLI configuration and protected new managed credentials and cached identities with Windows DPAPI.
- Added persistent settings for paths, appearance, transfer concurrency, bandwidth, retries, timeouts, and notifications.
- Added Windows application icon assets, dependency lockfiles, and verified Rclone packaging for the NSIS installer.
- Added a Windows WebView2 smoke test using isolated dummy remotes.
- Prefer the bundled engine during startup and share executable discovery across simultaneous requests.
- Localized account disconnect, transfer speed, Windows picker labels, and configuration errors. Added Windows regression coverage for multi-file selection and Google grant revocation followed by sign-in.

## 0.3.1

- Consolidated the sidebar account switcher and refreshed quota after authentication.
- Expanded identity response parsing.

## 0.3.0

- Added account identity lookup, a sidebar switcher, and a remembered active remote.
- Added post-login window focus, file context menus, properties, and folder creation.

## 0.2.0

- Added a responsive desktop layout, Light, Dark, and System themes, and About.
- Added browser authentication using existing local OAuth settings, Drive Trash with confirmation, folder search, and sorting.
- Improved Windows Rclone detection and folder-name preservation during transfers.
