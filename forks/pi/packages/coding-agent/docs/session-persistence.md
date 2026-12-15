# Session append persistence

[`SessionManager`](sdk.md#sessionmanager-api) keeps an append-only tree in memory and, for persistent sessions, in the [session JSONL file](session-format.md). The selected leaf is the entry from which the next append continues.

A failed custom journal used to advance the in-memory leaf before writing. For example, a read-only file could reject the journal, but the next tool result would name that absent journal as its parent. Reopening then lost the selected history chain even though the original bytes remained. Ordinary appends now persist a prospective batch before publishing it.

## Append phases

A **prospective batch** contains ready core telemetry and the requested entry, without changing the published entries, indexes, labels, or leaf.

1. Prepare parents and encode the batch before opening a writable descriptor.
2. For the first conversation, exclusively create the file with `wx` and write the header, previously accepted setup, and batch in their original order. Keep separate encoded lines rather than constructing one whole-history string.
3. For an already-flushed conversation, open the existing file with `O_WRONLY | O_APPEND`, append one combined batch, and close the owned descriptor once. A deleted file is not recreated without its header.
4. Only after successful writes, close, and dispatched `_persist` return, publish the complete batch and derived label indexes, then settle telemetry observers.

Explicit in-memory sessions still accept opaque non-JSON data without filesystem IO. Persistent setup-only entries stay in memory until the first user or assistant message. Neither mode claims that setup or metadata alone created a conversation file.

`branchWithSummary` stages its intended parent without changing the selected leaf first. A failed summary leaves the old selection intact. Successful appends preserve canonical content, signatures, images, model attribution, and accounting; they do not reconstruct records from encoded text.

## Failed and unknown outcomes

An **unknown persistence outcome** means writing or closing failed after a descriptor was acquired, so a prefix, fragment, or full entry may exist on disk. It does not mean that the journal is absent, rolled back, or successfully committed.

| Outcome | Published state | Further action |
| :--- | :--- | :--- |
| Encoding fails before writable open | Unchanged | A later explicit append may proceed. Previously accepted setup remains. |
| Writable open fails, including actual `EACCES`, `ENOENT`, or first-flush `EEXIST` | Unchanged | No bytes were written by this attempt. Correct the owned destination before a later explicit operation. |
| Acquired-descriptor identity verification refuses the destination | Unchanged | No journal bytes are written; close the owned descriptor once. An exclusively created first-flush file may remain empty. Correct the owned destination before a later explicit operation; there is no rollback. |
| Write or close fails | Unchanged | Preserve bytes and the original primary exception. Block unsafe continuation on this manager and failed identity. |
| Writes, close, and dispatch succeed | Complete batch | Continue normally; this is synchronous success, not crash durability. |

The manager retains the first failed path and observed device/inode, where available, and its cause. The same path stays blocked even if replaced; known hardlink aliases are also blocked. A deliberately chosen different healthy session can be used without clearing that first failure. If the original inode capture was unavailable, protection remains path-only: aliases at different paths cannot all be identified. A later path stat does not replace that original identity.

When the first poisoned inode is known, ordinary persistence and final metadata verify the actual acquired descriptor before any write, append, or separator. A matching inode or unavailable verification denies the operation before writing. The descriptor closes once, preserving verification errors over secondary close faults. Metadata refusal settles `error` nonfatally and does not enter the separator-write recovery path. This also covers a path changed to a known alias during caller re-encoding; it is not universal filesystem race protection.

If a second destination has another unknown ordinary write, the manager retains at most two failure records and becomes blocked for every persistent destination. New sessions, switches, branches, forks through that manager, and raw `_persist` cannot clear this state. An owner must explicitly create an independent manager for a healthy destination; this is not automatic retry or reconciliation of either failed file.

The public `_persist(entry, prefix?)` signature and append dispatch seam remain. Staged default dispatch validates the exact owned entry and prefix, and rejects nested or repeated calls before filesystem checks. Entering the default method is not proof that writing began or completed: its prewrite guard refusal does not invent a second unknown outcome. Raw calls persist without publishing tree entries. A throwing override outside the observed default IO outcome cannot establish zero bytes, including an override that calls through successfully and then throws; treat that outcome conservatively as unknown.

The primary write exception is preserved when close also fails. A close-only exception is primary. There is no close retry, automatic unlink, truncation, resend, or fabricated missing-parent record.

> [!WARNING]
> This is bounded manager-local protection, not a filesystem transaction, WAL, `fsync` guarantee, or cross-process recovery protocol. An independent manager or fresh process may observe physically complete but unacknowledged records. Existing replay can add a newline to an unterminated tail; opening is not proof that unknown bytes were untouched or reconciled. Migration and whole-file fork rewrites retain their separate storage behavior.

## Telemetry and observer settlement

**Settlement** removes a telemetry callback's completion ownership before invoking it. All batch entries, indexes, labels, and the final leaf are published before successful observers run. Each callback receives one of `persisted`, `memory`, `dropped`, or `error` at most once.

Observer exceptions are isolated from the journal outcome and original IO exception. A fixed non-payload diagnostic reports the observer fault. Post-settlement callbacks may read the complete graph and explicitly append; the outer publication does not overwrite their new leaf.

Buffering never probes the filesystem. It owns the supplied completion before checking known blocked paths or terminal state; those metadata windows settle `error` once without encoding, queue insertion, or throwing. Reentrant buffering also settles rejection after staging releases. A different destination after the first failure buffers normally without a filesystem check. A previously unknown alias can buffer, but the later checkpoint verifies identity before writing and settles it `error` if blocked.

A narrow synchronous staging guard rejects nested tree or identity mutation during encoding and IO. Reads remain available. Reentrant final telemetry flush defers without IO until a later explicit checkpoint. The guard is released before settlement callbacks.

Final metadata-only faults remain nonfatal. Their existing same-descriptor newline separator and process-wide separator fallback isolate a possibly partial metadata tail without truncating it. Ordinary unknown outcomes also enable that separator fallback for another preloaded writer, but do not unblock or acknowledge the failed writer.

On the currently blocked identity, or after terminal escalation, final telemetry flush consumes buffered rows and settles them `error` once without encoding, writing, publication, or poison clearing. Repeated flush does not acknowledge again. This permits normal `AgentSession.dispose()` cleanup while unsafe ordinary appends still fail. A deliberately selected healthy different destination after only the first failure retains normal metadata flushing.

## Regression coverage

- [Real filesystem append failures](../test/session-manager/append-failure.test.ts): DAC-dropped Linux file mode `0444`, actual `EACCES`, every committed graph authority, later tool-result parent and reopen equality; first-flush encoding/open failures and public override dispatch.
- [IO phases and settlement](../test/session-manager/append-failure-io.test.ts): actual partial bytes, close failures, primary exception identity, aliases, bounded repeated uncertainty, blocked versus healthy metadata flushing, reentrant mutation and observer faults.
- [Offline AgentSession boundary](../test/suite/session-append-failure.test.ts): delivered tool answer, real persistence failure, entry notification, provider-response consumption, unsafe follow-up rejection, abort, and non-writing disposal.
- [Existing metadata-tail controls](../test/session-core-telemetry-tail.test.ts): unchanged nonfatal separator behavior for preloaded writers, hardlinks, and replaced paths.
