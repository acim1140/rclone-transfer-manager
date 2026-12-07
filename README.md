# AlirDrive

A free, open-source Windows x64 desktop app for managing Google Drive files and transfers. Each installation connects to the user's own cloud accounts. The app runs locally and sends file operations directly to the provider through bundled Rclone.

[Website](https://alirdrive.my.id/) · [Downloads](https://alirdrive.my.id/download) · [Documentation](https://alirdrive.my.id/docs) · [Support](https://alirdrive.my.id/support) · [Privacy](https://alirdrive.my.id/privacy) · [Terms](https://alirdrive.my.id/terms)

## Install

See the [AlirDrive download page](https://alirdrive.my.id/download) for installer availability. Google restricted-scope verification is pending for public distribution. When a build is available, verify its SHA-256 checksum before installing. The installer includes Rclone v1.76.0 and uses Microsoft's WebView2 runtime. The app is unsigned, so Windows may show an unknown-publisher or SmartScreen prompt. Follow your organization's installation policy.

## Connect and switch Google Drive accounts

1. Open **Accounts → Add account → Sign in with Google**.
2. In your default browser, choose your Google account and authorize Drive access.
3. Return to AlirDrive. Use the sidebar switcher to select an account and see its email and storage. Use **Account details** to add a nickname, and **Refresh account** or **Reconnect** if access needs attention.

Each Google account has its own local credentials, file browser, permissions, and storage information. Official builds use the application's shared Google Desktop client. My Drive and available Shared Drives are shown for the selected account. **Disconnect account** clears a local connection. **Account details → Revoke Google access** also withdraws the Google grant for a connection created with AlirDrive's client. Cloud files stay available.

AlirDrive keeps the Windows application data identifier used by Rclone Transfer Manager. Existing settings, identities, managed credentials, and transfer history use the same paths. See [upgrade behavior](docs/development.md#upgrade-from-rclone-transfer-manager).

## Browse and transfer

- Navigate with breadcrumbs and folder history. Search and sort the current folder, and switch between list and grid view.
- Upload files and folders with the Windows picker or drop them from Explorer. Select **Download to…** to choose the destination.
- Use **Copy** or **Cut**, switch folders or accounts, and **Paste** into the destination. The transfer retains the accounts selected when it was queued.
- The transfer panel opens in the lower-right corner. Minimize it, close it, or open it again while jobs run. Recent results and logs are available in **History**.
- Open **Settings → Transfers** to choose **Balanced**, **High Performance**, or **Low Memory**. High Performance runs more small files and jobs in parallel. Low Memory uses 8 MiB Drive chunks and limits simultaneous uploads. Active jobs keep their original settings.
- Use **Settings → Language** for English, Bahasa Indonesia, or the operating system preference. The interface switches immediately.

[Architecture](docs/architecture.md) · [Transfer behavior](docs/transfers.md) · [Upload benchmark](docs/upload-performance.md) · [Known limitations](docs/limitations.md)

The local sharing and preview feature branch adds a **Share** action for connected Google Drive files and folders. It also supports previews for supported media, PDF, and text. **Settings → Transfers** controls whether previews pause during transfers and how much memory thumbnails may use. See the [feature implementation and QA notes](docs/sharing-preview.md) for the supported workflows.

## Build and contribute

See the [Windows development and build guide](docs/development.md), [developer Google configuration](docs/google-oauth.md), [Google verification packet](docs/google-verification.md), and [translation guide](docs/i18n.md). Pushes run Windows checks. A manually dispatched workflow can package an installer and checksum. Official builds require the approved application credentials.

## License

[MIT](LICENSE). Rclone's license and open-source dependency attributions are provided with the installer.
