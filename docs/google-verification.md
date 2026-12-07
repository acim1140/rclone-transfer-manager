# AlirDrive Google OAuth verification

## Scope justification for the review form

> AlirDrive is a Windows desktop application for browsing and transferring files across Google Drive accounts. It requests `https://www.googleapis.com/auth/drive` so users can browse, search within folders, download, rename, copy, move, and trash existing files and folders throughout the Drive locations they can access. Users can also upload local files and organize them within those locations, including Shared Drives subject to their permissions. These actions require read and write access to existing files chosen from the user's Drive, including files AlirDrive did not create or previously open. The `drive.file` scope would limit access to app-created files or files explicitly opened or shared with the app and would exclude the rest of the user's Drive from the file manager. A read-only scope cannot support user-initiated changes. AlirDrive also calls Drive `about.get` under the same Drive scope to display the connected account's name, email address, photo URL, and storage quota. The desktop application requests only the Drive scope.

**Actual access scope.** `https://www.googleapis.com/auth/drive`. Google Auth Platform may list `openid`, `userinfo.email`, and `userinfo.profile` from earlier configuration. The authorization request and token exchange in this implementation use the Drive scope and do not seek those identity scopes.

## Intended data use and flow

Drive user display name, email and profile photo identify each connected account and help prevent directing transfers to the wrong account. The stable Drive permission ID ties reconnect to the same account. The quota comes directly from Drive. File metadata supports listing, filtering, preview and selection. File contents travel only for a requested preview or transfer. The user selects endpoints for upload and download, or selects the accounts involved in a provider-to-provider operation.

```mermaid
flowchart LR
    User["User"] --> UI["AlirDrive UI"]
    UI --> Rust["Rust desktop backend"]
    Rust --> Browser["Default system browser"]
    Browser --> Consent["Google OAuth consent"]
    Consent --> Loopback["Desktop loopback callback"]
    Loopback --> Rust
    Rust --> OAuth["Google token and revocation endpoints"]
    Rust --> About["Google Drive about.get"]
    Rust --> Local["Windows profile with DPAPI-protected key and identity cache"]
    Rust --> Engine["Bundled Rclone"]
    Local --> Engine
    Engine <--> Drive["Google Drive"]
    Engine <--> Files["User-selected Windows files"]
    About --> Rust
    Rust --> UI
```

The OAuth callback binds to an ephemeral port on `127.0.0.1` and validates the callback path, host, random state, and single code. PKCE binds the exchange to the originating request. The Desktop client credentials are embedded at build time and are extractable from a Desktop build. User access and refresh tokens stay in the backend and Rclone. The UI receives display metadata and transfer progress. Photos may be retrieved directly from Google's image hosts.

There is no developer-operated data service, proxy, developer account, or telemetry in the desktop application. The official website distributes software and policy information. When Rclone can use a provider-supported server-side operation, the provider handles the transfer. Other transfers are handled by the desktop.

## Storage, retention and removal

| Data | Storage and retention |
| --- | --- |
| Access and refresh tokens | The default `%LOCALAPPDATA%\io.github.acim1140.rclonetransfermanager\rclone.conf` is encrypted by Rclone. The generated config password is stored as current-user Windows DPAPI data in `rclone.dpapi.json`. The password is passed to the local Rclone process. An explicitly selected external config must already be encrypted before AlirDrive writes a Google grant. |
| Account identity and quota | Cached in `identities.dpapi.json` with current-user Windows DPAPI protection. The selected cache entry is removed when a connection is removed. |
| Settings, transfer history, and log | Stored in the same local profile. The app keeps up to 200 finished transfer records, plus active jobs, and a rotating local log. File names, paths, and error information can appear locally. |
| OAuth callback state, verifier and authorization code | Held in memory during the sign-in flow. The listener closes after the callback, cancellation, or timeout. |

Rclone manages access-token refresh. When the Drive identity request receives an unauthorized response, Rust can have Rclone make a request and read the token Rclone saves. **Disconnect account** clears local credentials and the account's cached identity. **Revoke Google access** posts the refresh token to Google's revocation endpoint for the app's client and clears the local connection when Google accepts it. If the token is unavailable, or if the connection uses another client, the user can revoke access through Google Account connections. Google's revocation can affect other grants for that user in the same project. Disconnecting or revoking a connection preserves user cloud files. [Google Account connections](https://myaccount.google.com/connections)

The app uses Google data for visible user-facing features. The repository policy documents what the tested desktop build reads, stores and transmits. Keep the [official privacy page](https://alirdrive.my.id/privacy) and [official terms page](https://alirdrive.my.id/terms) consistent with it before submitting the build. Compliance review includes the [Google API Services User Data Policy and Limited Use requirements](https://developers.google.com/terms/api-services-user-data-policy).

The distribution QA found the official privacy and terms pages reachable. The published privacy page needs the Limited Use disclosure already included in the repository's [privacy policy draft](privacy.md). Publish the reviewed disclosure before the verification submission.

An isolated Windows test with the AlirDrive Desktop client completed system-browser consent for two authorized Google accounts. It verified switching between the displayed names, emails, profile photos and storage quotas, and checked encrypted credential storage. A fixture upload, download and copy between the accounts produced identical bytes when downloaded and compared. After closing the app, a separate test set a local QA token expiry in the past and confirmed that Rclone refreshed the token during a Drive quota request. The lifecycle test then disconnected one account, revoked the other through Google, and restored both through browser sign-in. It checked that both local connections and their cached identities were removed and that the revoked account retained its stable identifier after reauthorization.

## OAuth demonstration recording

1. Build AlirDrive with the official Desktop client. Prepare two approved test accounts containing only disposable demonstration files. Use an isolated Windows profile and keep client-secret files, tokens, and callback URLs out of view.
2. Start at the AlirDrive window. Show **Accounts → Add account → Sign in with Google**, the external browser, Google consent with AlirDrive branding, and the Drive permission. Show the user choosing their own account and completing consent.
3. Show the app returning to the account list with real account name, email, photo when provided, and storage quota. Connect the second account and switch between them.
4. Browse an existing file created before connecting, download it, then upload a disposable local file. Show rename, copy or move between test accounts, and Trash only on disposable cloud files. Show the live transfer panel and history.
5. Show **Disconnect account** on one test account and **Account details → Revoke Google access** on the other. Sign in again with the revoked account and show that it returns to the list. Show where users can revoke access independently in Google Account connections.
6. Open the official homepage, privacy policy and support links. Review the video for leaked credentials, private data or tokens before including it in the Console submission. Google asks for a demo covering each OAuth client used in the submission. [Google verification guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)

The developer reports that AlirDrive's domain, HTTPS, Search Console ownership, and OAuth Branding are verified. Restricted scope verification is pending. Submit after testing the official build and confirming the published policies match the application. Google decides whether any further assessment is required. [Restricted scope verification and assessments](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification#security_assessment)

## Sharing and preview feature candidate

The candidate uses the existing restricted Drive scope for explicit permission reads and updates, email invitations sent by Google, and user-requested content previews. Thumbnails are read for visible grid items. Permission display can include recipient names, emails, domains, and access roles. The local-only preview path is documented in [Sharing, preview, and performance](sharing-preview.md). Update the intended-use answers, published privacy disclosures, and demonstration video before submitting this candidate for distribution. If a use is new relative to what existing users were told, provide the updated disclosure and obtain consent as required by the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy). Review the restricted scope obligations for the updated feature set. The local feature work leaves the existing OAuth submission untouched.
