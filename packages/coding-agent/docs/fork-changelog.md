# Pi fork changelog

These notes cover changes made in the fork. See the [upstream changelog](../CHANGELOG.md) for Pi releases.

## Unreleased

### Added

- Added bounded Bedrock response observations to assistant diagnostics for successful, output-limited, and aborted responses, retaining request correlation and stop or usage receipt facts in saved sessions without logging content.
- Added typed registrations for custom-message and tool activity. Display caches are isolated and validated. See [Transcript activity](./activity.md).
- Added tags that identify which Code Mode calls produced child tool calls on the selected session branch. The transcript retains the recorded child tool names and parent details.

### Changed

- Activity summaries align on the left, count generic and native activity separately, use consistent categories, and reserve space for status and progress.
- Built-in compaction summaries appear in activity with their original token counts and can be expanded to show the summary.

### Fixed

- Bedrock stream interruptions no longer lose bounded body-termination evidence or appear successful after a stop event; partial content and received provider usage remain intact.
- Incomplete encrypted reasoning from length-stopped Bedrock responses is no longer replayed in future requests; saved transcripts and completed reasoning remain unchanged.
- Bedrock reasoning-only output-limit stops no longer qualify for context-compaction recovery, including records reporting zero output usage.
- Automatic compaction no longer retries Bedrock responses that hit the output limit after producing only reasoning. Compaction can still run when the context threshold is reached without triggering a retry.
- Session appends persist before they become visible and preserve the original write error on failure. The session blocks unsafe continuation if the write outcome is unknown. Telemetry observers receive one notification after publication is complete. See [Session append persistence](./session-persistence.md).
- When two extensions try to register the same activity, existing consumers recheck ownership on input updates without adopting a replacement registration.
- Unregistered idle control messages use the ordinary safe renderer rather than guessing whether a message should be muted.
