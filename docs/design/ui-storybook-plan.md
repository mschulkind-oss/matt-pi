---
title: "Generic UI Storybook and visual review harness — Implementation Plan"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute Tasks u1–u2 in tillr to build the real-renderer Storybook generator and verify gates."
depends-on:
  - ./ui-storybook.md
tags: [pi, tui, storybook, svg, html, screenshots, testing, plan]
summary: "Build hand-off for docs/design/ui-storybook.md: build real Go (pi-native-tui) and TypeScript (extensions) story runners emitting normalized Frame JSON, compile deterministic SVGs into a self-contained docs/storybook/index.html gallery, add on-demand PNG capture, and verify CI determinism."
---

# Implementation Plan: Generic UI Storybook and Visual Review Harness

**Status:** 2026-12-17. Completed against the tree.
**Settled design:** [`ui-storybook.md`](./ui-storybook.md) (`status: accepted`, `stage: DECIDED`).

## Precedence (what wins when things disagree)

1. **The design doc wins on behavior.** If this plan implies different behavior, the plan is wrong.
2. **The tree wins on fact — cosmetic drift only.** Follow moved paths or renamed helpers and record the adjustment in your commit and report.
3. **The plan is advice, and is the first thing to be wrong.** Never twist code to match an overtaken plan.

---

## Map

| Path | Change |
| :--- | :--- |
| `yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go` | new — offline Go story runner calling real `internal/markdown`, picker, and semantic renderers on deterministic fixtures to emit Frame JSON |
| `tools/storybook/ts-runner.mjs` | new — Node story runner calling `extensions/footer.ts` (`planStatusBar` / `renderStatusBarAnsi`) and extension widget fixtures to emit Frame JSON |
| `tools/storybook/frame-to-svg.mjs` | new — pure deterministic `frameToSvg(frame)` and `buildGalleryHtml(stories)` compiler with width/surface/state filters |
| `tools/storybook/build.mjs` | new — single-writer CLI (`npm run storybook:build`) running Go (`-mod=vendor`, `GOPROXY=off`) + TS runners and writing `docs/storybook/index.html` |
| `tools/storybook/screenshots.mjs` | new — on-demand headless PNG exporter (`npm run storybook:screenshots`) writing PNGs to `$YOLO_DURABLE_DIR/storybook-png/` (never `/tmp`) |
| `package.json` | update — add `storybook:build` and `storybook:screenshots` scripts |
| `docs/storybook/index.html` | new — generated self-contained HTML gallery with embedded real-renderer SVGs |
| `tests/tools/storybook.test.mjs` | new — unit & determinism tests for `frameToSvg`, `buildGalleryHtml`, and `npm run storybook:build` |
| [`docs/design/ui-storybook.md`](./ui-storybook.md) | update — set `stage: BUILT` and mark Decision Ledger `Built` rows `Yes` |
| [`docs/design/README.md`](./README.md) | update — add [`ui-storybook.md`](./ui-storybook.md) / [`ui-storybook-plan.md`](./ui-storybook-plan.md) entry |

---

## Reuse before you write

- **Go renderers:** [`yolo-packs/pi-native-tui/src/internal/markdown/`](../../yolo-packs/pi-native-tui/src/internal/markdown/) (`render.go`, `codeblock.go`, `diff.go`, `toolcard.go`), [`internal/viewport/`](../../yolo-packs/pi-native-tui/src/internal/viewport/), and `internal/semantic/` (once Task `n6` lands). Offline builds must pass `GOPROXY=off` and `-mod=vendor`.
- **TS SDK resolver:** [`tests/helpers/pi-sdk-resolver.mjs`](../../tests/helpers/pi-sdk-resolver.mjs) resolves `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` for Node scripts/tests.
- **Gallery styling & chrome:** [`docs/storybook/status-bar-preview.html`](../storybook/status-bar-preview.html) establishes the dark terminal-chrome SVG styling, column rulers (`0` / `80` / `120` / `160`), and surface/width filter bar.

---

## Traps

- **Offline `yolo-jail` Go builds:** Always invoke `go run -mod=vendor` / `go build -mod=vendor` with `GOPROXY=off` inside `yolo-packs/pi-native-tui/src`.
- **Never use `/tmp`:** Headless PNG exports must write to `$YOLO_DURABLE_DIR/storybook-png/` (falling back to `.yolo/durable/storybook-png/`), never `/tmp`.
- **Determinism:** Strip timestamps/PIDs at the fixture boundary so running `npm run storybook:build` twice produces byte-identical `docs/storybook/index.html`.
- **No golden PNGs in git:** Per [`OQ-US2`](./ui-storybook.md#decision-ledger), CI verifies real-renderer execution and `storybook:build` determinism; PNGs remain on-demand.

---

## Tasks

### Task u1: Build Go & TS story runners, pure SVG/HTML gallery compiler, and `storybook:build`

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go` builds and runs offline (`GOPROXY=off`, `-mod=vendor`), invoking real `pi-native-tui` renderers (`internal/markdown` code blocks, diffs, tool cards, and picker/semantic surfaces) across widths `80`, `120`, and `160` to emit normalized `FrameJson`.
  - **c2:** `tools/storybook/ts-runner.mjs`, `tools/storybook/frame-to-svg.mjs`, and `tools/storybook/build.mjs` (`npm run storybook:build`) compile real Go + TS `FrameJson` into deterministic SVGs inside a single self-contained `docs/storybook/index.html` with interactive Surface, Width (`48`/`80`/`120`/`160`), and State filters, handling empty/zero-row frames and wide Unicode/Nerd Font glyphs cleanly.
  - **c3:** `tests/tools/storybook.test.mjs` passes (covering pure `frameToSvg`/`buildGalleryHtml`, empty-frame handling, and byte-identical `storybook:build` determinism) and `cd yolo-packs/pi-native-tui/src && GOPROXY=off go test -mod=vendor -race ./...` passes.
- **Gates:**
  - `node --test tests/tools/storybook.test.mjs`
  - `cd yolo-packs/pi-native-tui/src && GOPROXY=off go test -mod=vendor -race ./...`
- **Commit:** `feat(storybook): add real-renderer Go/TS storybook generator and SVG/HTML gallery`

### Task u2: Add on-demand PNG capture, integrate status-bar stories, and mark `ui-storybook` BUILT

- **After:** u1, item-request-d1b7561d95
- **Seat:** verify
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `tools/storybook/screenshots.mjs` (`npm run storybook:screenshots`) renders `docs/storybook/index.html` via headless Chromium (when available, failing cleanly with an actionable message if absent) into `$YOLO_DURABLE_DIR/storybook-png/` (never `/tmp`).
  - **c2:** `tools/storybook/ts-runner.mjs` imports `STATUS_BAR_STORY_FIXTURES` and `planStatusBar`/`renderStatusBarAnsi` from the rewritten [`extensions/footer.ts`](../../extensions/footer.ts) and regenerates `docs/storybook/index.html` via `npm run storybook:build`.
  - **c3:** [`docs/design/ui-storybook.md`](./ui-storybook.md) is updated to `stage: BUILT` with Decision Ledger `Built: Yes`, [`docs/design/README.md`](./README.md) lists [`ui-storybook.md`](./ui-storybook.md) / [`ui-storybook-plan.md`](./ui-storybook-plan.md), and `uvx vantage-check docs/design/ui-storybook.md docs/design/ui-storybook-plan.md docs/design/README.md` exits `0`.
- **Gates:**
  - `npm run storybook:build`
  - `node --test tests/tools/storybook.test.mjs`
  - `uvx vantage-check docs/design/ui-storybook.md docs/design/ui-storybook-plan.md docs/design/README.md`
- **Commit:** `docs(storybook): integrate status-bar stories, add PNG capture, and mark ui-storybook built`
