# Rclone Transfer Manager

Lightweight Windows desktop GUI for Rclone, developed by **Muhammad Nazim (acim1140)**. Built with Tauri 2, Rust, React and TypeScript.

[Download releases](https://github.com/acim1140/rclone-transfer-manager/releases) · [Windows builds](https://github.com/acim1140/rclone-transfer-manager/actions)

## Features — v0.3.0

- Browse Google Drive and view storage quota.
- Upload and download files and folders, preserving folder names.
- Monitor transfers with progress and logs; cancel running transfers.
- Configure chunk size and parallel transfers.
- Switch Google Drive accounts and authenticate through the browser using existing local OAuth configuration.
- Move selected files and folders to Trash with confirmation.
- Search the current folder and sort by name, size or date.
- Responsive desktop layout with Light, Dark and System themes.
- About page with developer and engine information.

- Account identity lookup with remote-name fallback when unavailable.
- Sidebar account switcher and remembered active remote.
- Post-login application focus and success notification.
- File context menu, properties and new folder creation.

## Installation

1. Install Rclone: `winget install --id Rclone.Rclone -e`.
2. Restart PowerShell and configure a Google Drive remote using `rclone config`.
3. Download the Windows installer from Releases when available, or the latest successful Actions artifact.
4. Run the installer and select your remote.

The installer is unsigned. OAuth credentials and tokens should remain local; never commit your Rclone configuration to GitHub.

## Performance

The GUI uses the same local Rclone engine as the CLI. Equivalent transfer settings should deliver comparable throughput, subject to network and API limits.

## Development

Install Node.js 22, Rust MSVC and WebView2.

```powershell
npm install
npm run tauri dev
npm run tauri build
```

## Limitations

Early-stage software: test with nonessential files first. Automatic updates, persistent transfer history and pause/resume are not implemented. Successful CI builds do not establish runtime correctness.

## License

MIT.
