# Known limitations

- Google Drive sign-in requires an official build with an embedded client. Public distribution requires the developer's Google approval. Workspace policy can block a particular account or Shared Drive.
- Accounts configured with a different client can reconnect if their previous identity is known and matches. A legacy remote with neither usable access nor a cached identity may require adding the Google account again.
- Google Drive allows duplicate names. Resolve duplicate paths in Drive before using path-based actions in the app. The search box filters the current folder.
- Preview supports UTF-8 text and common raster images up to 2 MiB. Google-native files are transferred through Rclone's export formats where supported.
- Personal/account quota figures come from Google and may reflect pooled organizational storage. A Shared Drive can have different limits and policies. Unknown quota fields remain unavailable.
- Jobs use Rclone retries. Cancellation and retry operate at the transfer level. Completed files from a partly successful move can remain at the destination.
- The installer is unsigned. Windows may show an unknown-publisher or SmartScreen notice. Follow local Windows and organization policy.
- Externally supplied configurations use the supplied Rclone backend's security and permission settings. Keep them within your Windows profile or protect them with Rclone config encryption. Use one application instance for each writable config.
