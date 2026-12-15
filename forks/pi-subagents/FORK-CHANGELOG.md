# pi-subagents fork changelog

These notes cover changes made in the fork. See the [upstream changelog](./CHANGELOG.md) for upstream releases.

## Unreleased

### Added

- Reviewers can now view a committed range with `watchdog_diff` `from`/`to`, instead of asking the parent for a diff file.

### Changed

- A workflow preflight lane's `decision`, `claims`, `expectedOutput` or `independence` text longer than 256 characters is now shortened with an ellipsis instead of refusing the launch.
- A completion notice and a foreground result inlined the first 2,000 characters of a child's output, which for a worker, reviewer or browser validator is near-verbatim the artifact the run had already written to disk. The inline head is now 600 characters, closed by the path, size and line count of the file holding the rest and the explicit sentence `Preview only — read that file for the rest.` Workflow child previews keep the same bound above their own saved-output and artifact rows. Output with no readable file still stays whole, failure and attention evidence is still complete, and the full text is unchanged on disk.
- The bundled `worker`, `scout`, `reviewer` and `delegate` prompts now state the reporting contract: the final response is a bounded summary that names the artifact path(s) and the ONE evidence line, and never pasted file contents, diffs, logs or a report body. `scout` writes its report to the provided output file and reports that path.
- The always-sent `subagent` description keeps its launch-shape directive — independent lanes that need no review between them belong in ONE workflow call, not N async launches — and moves the rationale behind it (a child finishing inside a still-running workflow is a notice, not a wake) into the opt-in full description. The default description is 481 characters smaller, back inside the per-request tool-text budget the rationale had pushed it over.

### Fixed

- Stale-run reconciliation can no longer erase what a run published as it settled. The repair decides from a record it read earlier and writes `activityState: undefined` by design, so a run that ended partial-with-evidence lost the `needs_attention` it had just published — and the board row drawn from it. Each repair now re-reads the record immediately before it writes (awaited in the startup/turn-end sweep, synchronous for a status read) and leaves a record that settled first exactly as the runner wrote it. A dead-runner repair also no longer fails a record that paused or ended on its own, and one that appears while a repair is deciding is not overwritten.
