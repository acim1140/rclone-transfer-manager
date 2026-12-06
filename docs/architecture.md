# Local architecture

The React UI invokes typed Tauri commands. Rust manages local settings, Windows dialogs, Google OAuth, and Rclone subprocesses. The Windows device talks directly to Google and other configured storage providers. Rclone may use provider-supported server-side operations when possible. Cross-account copies can route data through the user's device.

## Google accounts

Rust opens the default browser after binding a temporary IPv4 loopback callback. It validates the request path, host, random state, and a single authorization code, exchanges the code and PKCE verifier with Google, then gets `user` and `storageQuota` from Drive `about.get`. Stable remote identifiers derive from the Drive permission ID. Reconnect validates the same account before writing the new connection.

A short-lived, randomly authenticated Rclone RC process writes the authorized connection on loopback. User credentials stay in Rust and Rclone. Rust reads the correct access token to request identity and quota. Rclone owns refresh token handling. The app can ask Rclone to make a Drive request if Google rejects an expired access token, then read the updated token.

## Local data

- The Windows user's LocalAppData profile holds an app-specific `rclone.conf`, settings, transfer history, bounded log, and DPAPI-protected identity cache.
- The managed OAuth configuration uses Rclone encryption. Its generated password is protected by Windows DPAPI under the current user and supplied to Rclone subprocesses. External configs retain their own password and file protection settings.
- Settings from previous installations persist under the same app identifier. An upgrade detects older settings that used the implicit global Rclone config and saves its existing path without copying the file. Existing explicit Rclone configuration paths remain saved. External configs must be encrypted before AlirDrive can store a Google grant in them.
- The app ignores implicit Rclone environment remotes. Debug QA keeps application state and fixture transfer files in separate directories. The active config and the app data directory are blocked as transfer endpoints in all builds. Known smoke fixture identifiers are suppressed in production account and transfer history views. Local configuration files are preserved.
- The UI remembers the active account and file layout in the local WebView2 profile. Tokens are never passed to the UI.

See [transfer behavior](transfers.md) and the [privacy policy](privacy.md).
