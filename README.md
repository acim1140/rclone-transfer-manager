# Rclone Transfer Manager

A Windows desktop graphical interface using your **existing local Rclone** installation and Google Drive OAuth configuration. Tauri 2, React, TypeScript and Rust.

## Features (v0.1 MVP)
- Detect Rclone and list configured cloud remotes.
- Browse Google Drive folders and show storage usage.
- Select files/folders for upload; download files/folders.
- Track running transfers with live logs; cancel transfers.
- Adjustable chunk size and parallel file count.

## Run
Install Node.js LTS, Rust MSVC and WebView2 (Windows), then run:

```powershell
npm install
npm run tauri dev
```

To build an installer:

```powershell
npm run tauri build
```

Or use **Actions → Build Windows installer → latest successful run → Artifacts** for unsigned Windows setup. Rclone must already be available on PATH (`rclone version`). The application never uploads your OAuth credentials to GitHub. The GUI controls the same Rclone executable as PowerShell, so equivalent command options should yield equivalent transfer throughput.

Not implemented in v0.1: persistence, pause/resume, rename/delete, system tray, auto update. This is early-stage software; test with nonessential files first.

MIT licensed.
