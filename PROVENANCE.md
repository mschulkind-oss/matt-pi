# Provenance, licenses, and release notes

## Where this tree came from

This repository contains product code and plain source snapshots of seven forked Pi packages under
`forks/`. The snapshots carry no old Git history; each fork branch is recreated from its recorded
upstream base with one clean commit per fork. `forks/pi-archimedes` is not included; its MIT attribution for the ported footer
remains in `THIRD_PARTY_NOTICES.md`.

## Upstream license notices (preserved in place)

All seven distributed fork source trees retain their upstream license files and per-package notices:

| Fork | Upstream | License notice in tree |
| :--- | :--- | :--- |
| `forks/pi` | `earendil-works/pi` | `forks/pi/LICENSE` (MIT; nested notices in packages) |
| `forks/pi-subagents` | `nicobailon/pi-subagents` | `forks/pi-subagents/LICENSE` (MIT) |
| `forks/pi-background-tasks` | `Jawfish/pi-background-tasks` | `forks/pi-background-tasks/LICENSE` (MIT) |
| `forks/pi-manage-todo-list` | `tintinweb/pi-manage-todo-list` | `forks/pi-manage-todo-list/LICENSE` (MIT) |
| `forks/pi-automode` | `czottmann/pi-automode` | `forks/pi-automode/LICENSE.md` (MIT) |
| `forks/pi-session-search` | `samfoy/pi-session-search` | `forks/pi-session-search/LICENSE` (MIT) |
| `forks/pi-extensions` | `yofriadi/pi-extensions` | `forks/pi-extensions/LICENSE` (MIT; nested notices in packages) |

The upstream patch graphs are **not relicensed**. Any published fork branch must keep upstream
ancestry, license, and notices intact.

## Owned code

The extensions in `extensions/`, the fork tooling in `bin/` and `tools/`, the profiler source in
`yolo-packs/pi-profiler/src/`, and the product tests are the owner's code. They are dual-licensed
under **Apache-2.0 OR MIT** (`LICENSE`, `LICENSE-MIT`), and `package.json` records
`Apache-2.0 OR MIT`. `extensions/footer.ts` derives from `pi-archimedes`'s MIT-licensed footer
package; its upstream attribution is retained in `THIRD_PARTY_NOTICES.md`. The clean-room
reimplementation of the ported footer pieces is tracked in `roadmap.md`.

## Fork branches are source trees, not old Git history

Each fork has a local `patch/<fork>` branch based on its recorded upstream base with one clean
snapshot commit on top; the fork pin and snapshot manifest record that commit. Each fork branch
keeps its upstream ancestor as its first parent and the fork delta as one commit. Pushing those
branches to `mschulkind-oss/matt-pi` makes the repository URL sufficient for every pack's
`patch_branch` locator.
