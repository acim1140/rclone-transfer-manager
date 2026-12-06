# Transfers

The Rust queue owns transfer IDs, source and destination, chosen conflict policy, process state, live statistics, and local history. Account switches do not modify those job endpoints. The frontend listens for queue records and job updates from Rust and gives the same records to Transfers, History, the global panel, the indicator, and notifications.

Jobs move through queued, preparing, transferring, and a terminal state. Rclone's JSON stats provide bytes, speed, ETA and per-file progress where available. Unknown sizes have indeterminate progress. The completion notification is displayed in-app.

Cancellation terminates the Rclone transfer process. A move can already have completed individual files. The app runs Rclone's move operation, which handles source deletion for each successful move. Closing the app interrupts running jobs. Retry starts a new Rclone operation, and retained partial results follow the selected conflict policy. A failed or interrupted Keep both job can reuse its resolved destination. Completed results can be cleared from the global panel while History retains them.

Default concurrency and bandwidth apply per job. The app serializes jobs that overlap on a destination or on the affected source. One application instance should own a configuration while performing transfers.
