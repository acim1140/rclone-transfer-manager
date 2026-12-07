---
title: Privacy policy
permalink: /privacy
---

# AlirDrive privacy policy

AlirDrive is a local Windows desktop application. You connect directly to Google or another storage provider configured on your device. The desktop application has no developer account registration, telemetry, transfer proxy, or developer-operated data server. Your files are transferred to and from the storage endpoints you select.

## Google data

With your consent, the app uses the Google Drive API to show your name, email, profile photo when available, quota and storage contents. It uses Drive access for actions you start, including upload, download, copy, move, rename and Trash. Google sign-in and authorization open in your system browser. Google returns the authorization code to AlirDrive over a temporary local callback. Google processes those requests under its own terms and privacy policy.

A shared OAuth client identifies the application. Individual accounts have separate authorization and local tokens. The app sends tokens to Google for access and uses Rclone for the cloud operations. Profile images may load directly from Google-hosted image domains. File contents, names, account details, and tokens are never sent to the developer.

The app's use and transfer to any other app of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

## Candidate disclosure for sharing and preview

When you open Share on a Google Drive item, AlirDrive reads permission information such as recipient names and email addresses, domains, and access roles. It sends your access changes to Google. If you select email notification, Google sends the invitation to the recipient. Public link access changes require confirmation in AlirDrive.

The app can fetch Google Drive thumbnails for visible items in grid view, text excerpts for opened previews, and byte ranges for requested video, audio, and PDF previews. Preview data is handled on your device. A configurable, account-separated thumbnail cache lives in memory, expires entries after five minutes, and clears them when the connection changes. Media previews use a local loopback endpoint with expiring, random request identifiers. The web interface receives the preview data and those identifiers. Google authorization credentials remain in the backend and Rclone.

## Local storage and removal

The app stores settings, account configuration, tokens, cached identity and quota, recent transfer history, and diagnostics locally. The default Google connection uses an encrypted Rclone configuration whose password is protected by Windows DPAPI for the current user. The identity cache is also protected with DPAPI. AlirDrive requires an explicitly selected external configuration to be encrypted before it stores a new Google grant there. The app blocks transfers of its own account data directory and the active Rclone configuration.

**Disconnect account** removes the selected local connection and identity cache. **Revoke Google access** sends the refresh token to Google's revocation endpoint and removes the local connection after Google accepts the request. You can also revoke the app through Google Account connections. Revocation can affect other installations using the same Google account and project. [Google Account connections](https://myaccount.google.com/connections)

The identity cache and credentials are retained until the account is removed or the application data is deleted. The app retains up to 200 finished transfer records, which can include file names, paths and error messages. The current application log rotates at approximately 256 KiB. Existing cloud files and previous local transfer records stay available after account removal. You can remove remaining app settings, logs, or history by deleting the app's local files under `%LOCALAPPDATA%\io.github.acim1140.rclonetransfermanager` after closing it. If you explicitly chose an external Rclone configuration, manage or remove that file separately.

For privacy questions, contact [AlirDrive Support](https://alirdrive.my.id/support). Avoid including personal files or credentials in public reports.
