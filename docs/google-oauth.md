# Google Drive configuration for maintainers

Use the AlirDrive Google OAuth **Desktop app** client for official builds. A fork uses its own desktop client and branding. The client identifies the application. Each user gives consent as their own Google identity and receives their own tokens and quota.

## One-time setup

1. Create or select the project in [Google Cloud Console](https://console.cloud.google.com/) and enable the **Google Drive API**.
2. Match **Branding**, **Audience**, and **Data Access** to the current AlirDrive project. The official homepage is [alirdrive.my.id](https://alirdrive.my.id/) and the privacy policy is at [alirdrive.my.id/privacy](https://alirdrive.my.id/privacy). Use Testing and explicitly approved test accounts during pre-release QA only.
3. Declare `https://www.googleapis.com/auth/drive`. The full Drive scope supports browsing existing files, uploads, downloads, moves, and Trash across folders and accounts. Google's per-file scope only covers files opened with or explicitly shared with the app. Drive `about.get` supplies the signed-in user's identity and quota through the Drive scope. The app consequently omits `openid`, `userinfo.email`, and `userinfo.profile`. Match the console submission to the scope actually requested by the build. [Drive scope guidance](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
4. Under **Clients**, create a **Desktop app** client. Copy its client ID and client secret from the downloaded desktop JSON into the build environment. Use the default browser and an ephemeral IPv4 loopback redirect. [Google Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)
5. Confirm eligibility for full Drive access and complete brand and restricted-scope verification before public distribution. Prepare an end-to-end walkthrough, a scope justification, public pages, and proof of authorized-domain ownership. Workspace administrators can still limit third-party access. [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)

## Load the client in a development shell

Keep the downloaded Desktop JSON outside the repository. The official workflow uses GitHub Actions secrets with the same names.

```powershell
$desktopClient = Get-Content -Raw -LiteralPath 'C:\path\to\downloaded-client.json' | ConvertFrom-Json
$env:RTM_GOOGLE_CLIENT_ID = $desktopClient.installed.client_id
$env:RTM_GOOGLE_CLIENT_SECRET = $desktopClient.installed.client_secret
npm.cmd run tauri dev
# In the build shell, require both values for the official installer.
$env:RTM_REQUIRE_GOOGLE_OAUTH = '1'
npm.cmd run tauri build
```

The build validates the pair and embeds it in Rust. The Desktop client is public, so its distributed client secret is extractable. Random OAuth state, PKCE, a loopback-only callback and isolated token storage protect user authorization. Keep downloaded JSON, user tokens, and test profiles out of Git and installer resources.

### Forks

Create a Desktop client in the fork maintainer's project and use its branding and privacy URLs. Set the two build variables locally and the two Actions secrets in the fork. Existing accounts should reconnect with the same Google account after switching the application client. Keep the Tauri identifier consistent within the same distribution to retain its local application data. Use a separate identifier for an independently distributed fork.

## Quotas and cost

Drive enforces per-user and shared project limits. A widely distributed app can hit project throttling even while individual users are within their storage quotas. The Standard Tier is the free tier. Google documents Standard Tier enforcement and optional Scaled Tier billing from April 1, 2027. Keep Standard Tier and accept throttling for the Rp0 target. Monitor project quota in Google Cloud. [Drive API quotas](https://developers.google.com/workspace/drive/api/guides/quotas)

Google describes security assessment requirements for apps that store or transmit restricted data through servers. This application routes access directly between the desktop and Google and has no developer service. Google makes the verification and assessment decision. If an independent assessment is required, get its cost and maintainer approval before spending or distributing. [Google security assessment requirements](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification#security_assessment)
